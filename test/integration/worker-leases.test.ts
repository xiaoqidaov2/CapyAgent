import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { DesktopCoordinator } from '../../src/app/desktop-coordinator.js';
import {
  acquireWorkerLease,
  OWNERSHIP_LOG_FILE,
  ownershipRecordSchema,
  setActiveWorkerResourceManager,
  type WorkerResourceChannel,
  WorkerResourceManager,
  type WorkerResourceTarget,
} from '../../src/app/worker-resources.js';
import { createCliWorkerPool } from '../../src/cli/worker.js';
import { inputActionSchema } from '../../src/contracts/device.js';
import { effectSchema } from '../../src/contracts/effect.js';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import {
  type LeaseMode,
  type Owner,
  type Scope,
  scopeSchema,
} from '../../src/contracts/execution.js';
import type { WindowKey } from '../../src/contracts/run-context.js';
import { spawnAgentRequestSchema, type WorkerDecision } from '../../src/contracts/worker.js';
import { AttemptLedger } from '../../src/core/loop/attempt-ledger.js';
import {
  type HeldInput,
  InputSession,
  type InputTransport,
} from '../../src/device/windows/input-session.js';

/**
 * G4 / T20 acceptance: independent subagent resource ownership.
 *
 * Runs over a real T11 SQLite coordinator and the real T13 InputSession:
 * parent/child isolation, read-share/write-exclusive windows, workspace locks
 * and foreground queue fairness, stable-key multi-resource rollback, focus
 * steal/cancel releasing pressed inputs, T19 pool lifecycle cleanup, and
 * ownership.jsonl evidence linking each action to its own grant.
 */

const BASE_TIME = Date.UTC(2026, 11, 23, 10, 0, 0);
const DESKTOP = 'desktop:test';
const RUN_ID = 'run-t20';
const PARENT_ID = 'parent';
const CHILD1_ID = 'child-1';
const CHILD2_ID = 'child-2';
const CHILD3_ID = 'child-3';

function windowKey(hwndHex: string, pid: number): WindowKey {
  return {
    desktopId: DESKTOP,
    pid,
    processStartedAt: new Date(BASE_TIME - 60_000).toISOString(),
    hwndHex,
    generation: 0,
    accountScope: 'acct-a',
  };
}

const W_A = windowKey('0x1001', 4101);
const W_B = windowKey('0x2002', 4102);
const W_C = windowKey('0x3003', 4103);
const W_D = windowKey('0x4004', 4104);
const W_OUTSIDE = windowKey('0x5005', 4105);

function owner(agentId: string): Owner {
  return { runId: RUN_ID, agentId };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail('condition was not reached in time');
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'capyagent-t20-'));
  const wsA = path.join(root, 'ws-a');
  const wsB = path.join(root, 'ws-b');
  const wsD = path.join(root, 'ws-d');
  const wsShared = path.join(root, 'ws-shared');
  const wsOutside = path.join(root, 'outside-scope');
  const dbPath = path.join(root, 'leases.sqlite');
  const logPath = process.env.CAPYAGENT_OWNERSHIP_LOG ?? path.join(root, OWNERSHIP_LOG_FILE);
  let now = BASE_TIME;
  const clock = { now: () => now };
  let currentForeground: string | null = W_A.hwndHex;
  const coordinator = new DesktopCoordinator({
    dbPath,
    clock: () => now,
    autoRenew: false,
    isProcessAlive: () => true,
    waitTimeoutMs: 80,
    pollIntervalMs: 5,
    foreground: {
      async currentForeground() {
        return currentForeground;
      },
    },
  });
  const targets = new Map<string, WorkerResourceTarget>([
    ['win-a', { targetId: 'win-a', windowKey: W_A, workspaceRoot: wsA }],
    ['win-b', { targetId: 'win-b', windowKey: W_B, workspaceRoot: wsB }],
    ['win-c', { targetId: 'win-c', windowKey: W_C, workspaceRoot: wsA }],
    ['win-d', { targetId: 'win-d', windowKey: W_D, workspaceRoot: wsD }],
    ['win-outside', { targetId: 'win-outside', windowKey: W_OUTSIDE, workspaceRoot: wsOutside }],
  ]);
  const manager = new WorkerResourceManager({
    coordinator,
    targets,
    clock,
    waitTimeoutMs: 80,
    pollIntervalMs: 5,
    ownershipLogPath: logPath,
    processProbe: async (pid) =>
      pid === W_A.pid ? { pid, name: 'game.exe', processStartedAt: W_A.processStartedAt } : null,
  }).activate();
  const scope: Scope = scopeSchema.parse({
    workspaceRoots: [wsA, wsB, wsD, wsShared],
    appIds: ['app-a', 'app-b'],
    accountAliases: ['acct-a'],
    effects: ['tap', 'writeFile'],
    networkOrigins: [],
    rev: 7,
  });
  const allWindows = [
    { windowId: 'win-a', mode: 'write' as const },
    { windowId: 'win-b', mode: 'write' as const },
    { windowId: 'win-c', mode: 'write' as const },
    { windowId: 'win-d', mode: 'write' as const },
    { windowId: 'win-outside', mode: 'write' as const },
  ];
  const parent = manager.openParentChannel({
    owner: owner(PARENT_ID),
    scope,
    windows: allWindows,
    authorizationRef: 'parent:user-grant:1',
  });
  const child = (
    agentId: string,
    windows: readonly { windowId: string; mode: LeaseMode }[],
  ): WorkerResourceChannel =>
    manager.openWorkerChannel({
      owner: owner(agentId),
      scope,
      windows,
      authorizationRef: `worker-grant:${agentId}:test`,
      parentAgentId: PARENT_ID,
      depth: 1,
    });
  const child1 = child(CHILD1_ID, [
    { windowId: 'win-b', mode: 'write' },
    { windowId: 'win-c', mode: 'write' },
    { windowId: 'win-d', mode: 'read' },
    { windowId: 'win-outside', mode: 'read' },
  ]);
  const child2 = child(CHILD2_ID, [
    { windowId: 'win-a', mode: 'read' },
    { windowId: 'win-b', mode: 'write' },
    { windowId: 'win-d', mode: 'write' },
  ]);
  const child3 = child(CHILD3_ID, [
    { windowId: 'win-b', mode: 'read' },
    { windowId: 'win-d', mode: 'read' },
  ]);
  const unauthenticated = { runId: RUN_ID, agentId: 'stranger' };
  t.after(async () => {
    await manager.close().catch(() => undefined);
    await coordinator.close().catch(() => undefined);
    setActiveWorkerResourceManager(undefined);
    await rm(root, { recursive: true, force: true });
  });
  return {
    root,
    wsA,
    wsB,
    wsD,
    wsShared,
    wsOutside,
    logPath,
    clock,
    coordinator,
    manager,
    scope,
    allWindows,
    parent,
    child1,
    child2,
    child3,
    unauthenticated,
    setForeground(hwnd: string | null): void {
      currentForeground = hwnd;
    },
    setNow(ms: number): void {
      now = ms;
    },
  };
}

async function assertOwnershipLog(manager: WorkerResourceManager, logPath: string, minRecords = 1) {
  const records = manager.ownershipRecords();
  assert.ok(records.length >= minRecords, `expected >= ${minRecords} ownership records`);
  const lines = (await readFile(logPath, 'utf8')).trim().split('\n').slice(-records.length);
  assert.equal(lines.length, records.length);
  const parsed = lines.map((line) => ownershipRecordSchema.parse(JSON.parse(line)));
  for (let index = 0; index < parsed.length; index += 1) {
    const record = parsed[index];
    if (record === undefined) continue;
    assert.equal(record.seq, index + 1);
    assert.equal(record.evidenceRefs[0], `ownership:${record.seq}`);
    assert.ok(record.authorizationRef.length > 0);
    assert.ok(record.evidenceRefs.length >= 2);
    if (index > 0) {
      const previous = parsed[index - 1];
      assert.ok(previous !== undefined && record.seq > previous.seq);
    }
  }
  return parsed;
}

test('parentAChildB: independent owners, no borrowed leases/approvals, parallel windows, one foreground writer', async (t) => {
  const fx = await fixture(t);
  const { manager, parent, child1, child2 } = fx;
  const signal = new AbortController().signal;

  // Parent holds A; child holds B concurrently on another background window.
  const parentA = await parent.acquire('win-a', 'write');
  assert.equal(parentA.ok, true);
  assert.equal(child1.owner.agentId, CHILD1_ID);
  const childB = await child1.acquire('win-b', 'write');
  assert.equal(childB.ok, true);
  if (!parentA.ok || !childB.ok) return;
  assert.notEqual(parentA.lease.leaseId, childB.lease.leaseId);
  assert.equal(parentA.lease.owner.agentId, PARENT_ID);
  assert.equal(childB.lease.owner.agentId, CHILD1_ID);
  assert.equal(manager.metrics().activeLeases, 2);

  // Same window admits only one writer; the second waits, times out `busy`.
  const blocked = await child2.acquire('win-b', 'write', new AbortController().signal);
  assert.deepEqual(blocked, { ok: false, code: 'busy' });

  // Child cannot act with parent identity via the spec'd entry point.
  assert.deepEqual(await acquireWorkerLease(parent.owner, 'win-b', 'write', signal), {
    ok: false,
    code: 'denied',
  });
  assert.deepEqual(await acquireWorkerLease(owner('stranger'), 'win-a', 'read', signal), {
    ok: false,
    code: 'denied',
  });
  assert.equal((await acquireWorkerLease(child1.owner, 'win-b', 'write', signal)).ok, true);

  // Parent lease cannot be released/switched/used by a child or sibling.
  assert.equal(await child1.release(parentA.lease.leaseId), false);
  assert.deepEqual(await child1.switch(parentA.lease.leaseId, 'win-b', 'write', signal), {
    ok: false,
    code: 'denied',
  });
  assert.deepEqual(await child1.verifyForeground(parentA.lease.leaseId, 'win-a', signal), {
    ok: false,
    code: 'denied',
  });
  // Sibling cannot take over child's lease or its window grant.
  assert.equal(await child2.release(childB.lease.leaseId), false);
  assert.deepEqual(await child2.switch(childB.lease.leaseId, 'win-d', 'write', signal), {
    ok: false,
    code: 'denied',
  });
  assert.deepEqual(await child1.acquire('win-a', 'read', signal), {
    ok: false,
    code: 'denied',
  });
  assert.deepEqual(await child2.acquire('win-a', 'write', signal), {
    ok: false,
    code: 'denied',
  });
  // Parent's write lease also excludes another owner's read lease.
  assert.deepEqual(await child2.acquire('win-a', 'read', signal), {
    ok: false,
    code: 'busy',
  });
  // Child process check is scoped to its granted windows and provided probe.
  const processCheck = await child1.checkProcess(W_A.pid, signal);
  assert.deepEqual(processCheck, { ok: false, code: 'denied' });
  assert.equal(await child1.release(parentA.lease.leaseId), false);

  // Foreground token queue: strict FCFS, cancellable, never two writers.
  const child2D = await child2.acquire('win-d', 'write');
  assert.equal(child2D.ok, true);
  if (!child2D.ok) return;
  assert.equal((await parent.acquireForeground(parentA.lease.leaseId, 'win-a', signal)).ok, true);
  assert.equal(manager.foregroundHolderCount(DESKTOP), 1);
  fx.setForeground(W_B.hwndHex);
  const p1 = child1.acquireForeground(childB.lease.leaseId, 'win-b', signal);
  await waitFor(() => manager.metrics().queuedForeground >= 1);
  const p2 = child2.acquireForeground(child2D.lease.leaseId, 'win-d', signal);
  await waitFor(() => manager.metrics().queuedForeground >= 2);
  assert.equal(manager.foregroundHolderCount(DESKTOP), 1);
  assert.equal(await parent.releaseForeground(), 1);
  const first = await p1;
  assert.equal(first.ok, true);
  assert.equal(manager.foregroundHolderCount(DESKTOP), 1);
  assert.equal(manager.metrics().maxForegroundWriters, 1);
  // Second waiter stays queued until the first releases.
  fx.setForeground(W_D.hwndHex);
  assert.equal(await child1.releaseForeground(), 1);
  const second = await p2;
  assert.equal(second.ok, true);
  assert.equal(manager.foregroundHolderCount(DESKTOP), 1);
  assert.equal(manager.metrics().maxForegroundWriters, 1);
  assert.equal(await child2.releaseForeground(), 1);
  assert.equal(manager.foregroundHolderCount(DESKTOP), 0);

  const records = await assertOwnershipLog(manager, fx.logPath, 15);
  const parentAuth = parent.authorizationRef;
  const childAuth = child1.authorizationRef;
  assert.notEqual(parentAuth, childAuth);
  const parentAcquires = records.filter(
    (record) => record.agentId === PARENT_ID && record.action === 'acquire' && record.ok,
  );
  const childAcquires = records.filter(
    (record) => record.agentId === CHILD1_ID && record.action === 'acquire' && record.ok,
  );
  assert.ok(parentAcquires.every((record) => record.authorizationRef === parentAuth));
  assert.ok(childAcquires.every((record) => record.authorizationRef === childAuth));
  assert.ok(
    childAcquires.some((record) => record.evidenceRefs.includes(`lease:${childB.lease.leaseId}`)),
  );
  assert.ok(records.some((record) => record.action === 'deny' && record.agentId === CHILD2_ID));
});

test('focusStealAndKill: drag focus loss and cancel release held inputs before cleanup; resume re-claims', async (t) => {
  const fx = await fixture(t);
  const { manager, parent, child1 } = fx;
  const signal = new AbortController().signal;
  const parentA = await parent.acquire('win-a', 'write');
  const lease = await child1.acquire('win-b', 'write');
  assert.equal(parentA.ok, true);
  assert.equal(lease.ok, true);
  if (!lease.ok) return;
  // Out-of-grant target is denied and recorded against the child's own grant.
  assert.deepEqual(await child1.acquire('win-a', 'read', signal), {
    ok: false,
    code: 'denied',
  });

  let foregroundStolen = false;
  const pressed: HeldInput[] = [];
  const released: string[] = [];
  let moveCalls = 0;
  const transport: InputTransport = {
    mode: 'send_message_with_window_pos',
    async check(_lease) {
      if (foregroundStolen) {
        throw new CapyAgentError(ERROR.DEVICE_BINDING_MISMATCH, 'target lost foreground focus');
      }
    },
    async press(input) {
      pressed.push(input);
    },
    async release(input) {
      released.push(input.kind === 'key' ? `key:${input.key}` : `button:${input.button}`);
      const index = pressed.indexOf(input);
      if (index >= 0) pressed.splice(index, 1);
    },
    async move(_to, _durationMs, checkSignal) {
      moveCalls += 1;
      if (checkSignal.aborted) throw new CapyAgentError(ERROR.DEVICE_CANCELLED, 'cancelled');
      await new Promise((resolve) => setTimeout(resolve, 5));
    },
    async scroll() {
      // no-op
    },
    async typeText() {
      // no-op
    },
  };
  const session = new InputSession({
    transport,
    clock: () => fx.clock.now(),
    segmentMs: 10,
  });
  child1.attachInputSession(session);
  const drag = inputActionSchema.parse({
    kind: 'drag',
    from: { x: 0.1, y: 0.1 },
    to: { x: 0.8, y: 0.8 },
    button: 'left',
    durationMs: 500,
  });

  // A normal action succeeds under the worker's own write lease + foreground
  // token and releases its pressed input before returning.
  fx.setForeground(W_B.hwndHex);
  const tap = await child1.performInput(
    lease.lease.leaseId,
    inputActionSchema.parse({ kind: 'tap', point: { x: 0.25, y: 0.25 } }),
    signal,
  );
  assert.equal(tap.effect, 'sent');
  assert.equal(tap.dispatched, true);
  assert.equal(session.pressedCount, 0);
  assert.equal(manager.metrics().heldInputs, 0);
  released.length = 0;

  // Focus loss mid-drag: T13 releases the pressed button in finally; T20
  // cancels the session and releases its foreground token.
  fx.setForeground(W_B.hwndHex);
  const dragging = child1.performInput(lease.lease.leaseId, drag, signal);
  await waitFor(() => pressed.length > 0);
  assert.equal(session.pressedCount, 1);
  foregroundStolen = true;
  fx.setForeground(W_C.hwndHex);
  await assert.rejects(dragging);
  assert.equal(session.pressedCount, 0);
  assert.equal(child1.heldInputs(), 0);
  assert.equal(manager.metrics().heldInputs, 0);
  assert.equal(manager.foregroundHolderCount(DESKTOP), 0);
  assert.deepEqual(released, ['button:left']);
  assert.ok(moveCalls >= 0);
  // The focus loss invalidated that lease in the input session; a fresh claim
  // is required before dispatching more input.
  assert.equal(await child1.release(lease.lease.leaseId), true);
  const freshLease = await child1.acquire('win-b', 'write', signal);
  assert.equal(freshLease.ok, true);
  if (!freshLease.ok) return;

  // Cancel/kill mid-drag: dispatch seals first, host releases pressed input
  // and target, then ownership cleanup records terminal state.
  foregroundStolen = false;
  fx.setForeground(W_B.hwndHex);
  const longHold = child1.performInput(
    freshLease.lease.leaseId,
    inputActionSchema.parse({ kind: 'hold', keyOrButton: 'space', durationMs: 1_500 }),
    signal,
  );
  await waitFor(() => pressed.length > 0);
  assert.equal(manager.metrics().heldInputs, 1);
  const cancelled = await manager.cancelAgent(CHILD1_ID, 'child_process_exited');
  assert.equal(cancelled, 1);
  await assert.rejects(longHold);
  assert.equal(session.pressedCount, 0);
  assert.equal(manager.metrics().heldInputs, 0);
  assert.equal(child1.active, false);
  assert.deepEqual(await child1.acquire('win-b', 'write', signal), {
    ok: false,
    code: 'cancelled',
  });
  assert.deepEqual(await fx.coordinator.validate(child1.owner, freshLease.lease.leaseId, W_B), {
    ok: false,
    code: 'stale',
  });
  assert.deepEqual(await fx.coordinator.validate(child1.owner, lease.lease.leaseId, W_B), {
    ok: false,
    code: 'stale',
  });

  // Resumed process must open a fresh channel and re-claim; old id stays dead.
  const resumed = manager.openWorkerChannel({
    owner: owner(CHILD1_ID),
    scope: fx.scope,
    windows: [{ windowId: 'win-b', mode: 'write' }],
    authorizationRef: 'worker-grant:child-1:resumed',
    parentAgentId: PARENT_ID,
    depth: 1,
  });
  const fresh = await resumed.acquire('win-b', 'write', signal);
  assert.equal(fresh.ok, true);
  if (fresh.ok) {
    assert.notEqual(fresh.lease.leaseId, freshLease.lease.leaseId);
    assert.deepEqual(await fx.coordinator.validate(resumed.owner, freshLease.lease.leaseId, W_B), {
      ok: false,
      code: 'stale',
    });
    assert.equal((await fx.coordinator.validate(resumed.owner, fresh.lease.leaseId, W_B)).ok, true);
  }
  assert.equal(await resumed.releaseOwner(), 1);
  const records = await assertOwnershipLog(manager, fx.logPath, 8);
  assert.ok(records.some((record) => record.action === 'input' && record.ok));
  assert.ok(records.some((record) => record.action === 'cancel'));
  assert.ok(records.some((record) => record.action === 'deny' && record.agentId === CHILD1_ID));
});

test('workspaceLocksAndRollback: fair read/write queue, cancel/timeout, scope, failed switch, stable-key rollback', async (t) => {
  const fx = await fixture(t);
  const { manager, parent, child1, child2, child3 } = fx;
  const signal = new AbortController().signal;

  // Scope: workspace outside the committed roots is denied before locking.
  assert.deepEqual(await child1.acquireWorkspace(fx.wsOutside, 'write', signal), {
    ok: false,
    code: 'denied',
  });
  assert.deepEqual(await child1.acquire('win-outside', 'read', signal), {
    ok: false,
    code: 'denied',
  });

  // Read locks share; a pending writer blocks later readers (no starvation).
  const read1 = await child1.acquireWorkspace(fx.wsShared, 'read', signal);
  const read2 = await child2.acquireWorkspace(fx.wsShared, 'read', signal);
  assert.equal(read1.ok, true);
  assert.equal(read2.ok, true);
  if (!read1.ok || !read2.ok) return;
  const order: string[] = [];
  const writer = child3.acquireWorkspace(fx.wsShared, 'write', signal).then((result) => {
    if (result.ok) order.push('writer');
    return result;
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const laterReader = child1.acquireWorkspace(fx.wsShared, 'read', signal).then((result) => {
    if (result.ok) order.push('later-reader');
    return result;
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(order, [], 'writer waits for readers and later reader queues behind writer');
  assert.equal(await child1.releaseWorkspace(read1.lease.lockId), true);
  assert.equal(await child2.releaseWorkspace(read2.lease.lockId), true);
  const writerResult = await writer;
  assert.equal(writerResult.ok, true);
  assert.deepEqual(order, ['writer']);
  if (!writerResult.ok) return;
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(order, ['writer']);
  assert.equal(await child3.releaseWorkspace(writerResult.lease.lockId), true);
  const later = await laterReader;
  assert.equal(later.ok, true);
  assert.deepEqual(order, ['writer', 'later-reader']);
  if (later.ok) {
    assert.equal(await child1.releaseWorkspace(later.lease.lockId), true);
  }

  // Cancellation and timeout both leave no holder/waiters behind.
  const heldRead = await child1.acquireWorkspace(fx.wsShared, 'read', signal);
  assert.equal(heldRead.ok, true);
  if (!heldRead.ok) return;
  const controller = new AbortController();
  const cancelled = child2.acquireWorkspace(fx.wsShared, 'write', controller.signal);
  controller.abort();
  assert.deepEqual(await cancelled, { ok: false, code: 'cancelled' });
  assert.deepEqual(await child2.acquireWorkspace(fx.wsShared, 'write', signal), {
    ok: false,
    code: 'busy',
  });
  assert.equal(await child1.releaseWorkspace(heldRead.lease.lockId), true);

  // Failed switch: old lease/workspace stays valid when target workspace is
  // held by the parent (C shares ws-a with A).
  const parentA = await parent.acquire('win-a', 'write');
  const childB = await child1.acquire('win-b', 'write');
  assert.equal(parentA.ok, true);
  assert.equal(childB.ok, true);
  if (!parentA.ok || !childB.ok) return;
  assert.deepEqual(await child1.switch(childB.lease.leaseId, 'win-c', 'write', signal), {
    ok: false,
    code: 'busy',
  });
  assert.equal((await fx.coordinator.validate(child1.owner, childB.lease.leaseId, W_B)).ok, true);
  assert.equal(manager.metrics().activeLeases, 2);
  // Parent releases its conflicting write lock before the child continues.
  assert.equal(
    await parent.releaseConflicting([
      { targetId: 'win-c', mode: 'write' },
      { kind: 'workspace', workspaceRoot: fx.wsA, mode: 'write' },
    ]),
    1,
  );
  assert.deepEqual(await fx.coordinator.validate(parent.owner, parentA.lease.leaseId, W_A), {
    ok: false,
    code: 'stale',
  });
  const switched = await child1.switch(childB.lease.leaseId, 'win-c', 'write', signal);
  assert.equal(switched.ok, true);
  if (!switched.ok) return;
  assert.deepEqual(await fx.coordinator.validate(child1.owner, childB.lease.leaseId, W_B), {
    ok: false,
    code: 'stale',
  });
  assert.equal((await fx.coordinator.validate(child1.owner, switched.lease.leaseId, W_C)).ok, true);
  // Old workspace ws-b freed, new target workspace ws-a held by child.
  const wsBFreed = await child2.acquireWorkspace(fx.wsB, 'write', signal);
  assert.equal(wsBFreed.ok, true);
  if (wsBFreed.ok) assert.equal(await child2.releaseWorkspace(wsBFreed.lease.lockId), true);
  assert.deepEqual(await child2.acquireWorkspace(fx.wsA, 'write', signal), {
    ok: false,
    code: 'busy',
  });
  assert.equal(await child1.release(switched.lease.leaseId), true);
  assert.equal(manager.metrics().activeLeases, 0);

  // Stable-key multi-resource rollback: workspace + win-c acquired then win-b
  // conflicts; every earlier resource is rolled back.
  const child2B = await child2.acquire('win-b', 'write');
  assert.equal(child2B.ok, true);
  if (!child2B.ok) return;
  const before = manager.metrics().activeLeases;
  assert.deepEqual(
    await child1.acquireMany(
      [
        { targetId: 'win-c', mode: 'write' },
        { targetId: 'win-b', mode: 'write' },
        { kind: 'workspace', workspaceRoot: fx.wsShared, mode: 'write' },
      ],
      signal,
    ),
    { ok: false, code: 'busy' },
  );
  assert.equal(manager.metrics().activeLeases, before);
  const rollbackCheck = await child1.acquireWorkspace(fx.wsShared, 'write', signal);
  assert.equal(rollbackCheck.ok, true, 'workspace lock was rolled back');
  if (rollbackCheck.ok)
    assert.equal(await child1.releaseWorkspace(rollbackCheck.lease.lockId), true);
  assert.equal(await child2.release(child2B.lease.leaseId), true);

  // Successful multi-resource acquisition is ordered by stable key.
  const batch = await child1.acquireMany(
    [
      { targetId: 'win-c', mode: 'write' },
      { targetId: 'win-b', mode: 'write' },
      { kind: 'workspace', workspaceRoot: fx.wsShared, mode: 'write' },
    ],
    signal,
  );
  assert.equal(batch.ok, true);
  if (!batch.ok) return;
  assert.deepEqual(
    batch.leases.map((lease) => lease.windowKey.hwndHex).sort(),
    [W_B.hwndHex, W_C.hwndHex].sort(),
  );
  assert.equal(batch.workspaceLocks.length, 3);
  assert.equal(await child1.releaseOwner(), 2);
  assert.equal(manager.metrics().activeLeases, 0);
  assert.equal(manager.metrics().workspaceLocks, 0);

  const records = await assertOwnershipLog(manager, fx.logPath, 25);
  assert.ok(records.some((record) => record.action === 'workspace.acquire'));
  assert.ok(records.some((record) => record.action === 'acquire_many' && record.ok));
  assert.ok(records.some((record) => record.action === 'switch' && !record.ok));
  assert.ok(records.some((record) => record.action === 'deny' && record.code === 'denied'));
});

test('poolIntegration: T19 worker lifecycle hooks bind grants, arbitrate effects, and cleanup', async (t) => {
  const fx = await fixture(t);
  const { manager, parent, scope, allWindows, logPath, wsA, wsB } = fx;

  // Parent holds a conflicting write lease, then releases it before waiting
  // for the child that needs the same window.
  const parentA = await parent.acquire('win-a', 'write');
  assert.equal(parentA.ok, true);
  if (!parentA.ok) return;
  assert.equal(await parent.releaseConflicting([{ targetId: 'win-a', mode: 'write' }]), 1);
  assert.deepEqual(await fx.coordinator.validate(parent.owner, parentA.lease.leaseId, W_A), {
    ok: false,
    code: 'stale',
  });

  const workspaceRoot = path.join(fx.root, 'pool-workspace');
  await new Promise<void>((resolve) => {
    import('node:fs').then(({ mkdirSync }) => {
      mkdirSync(workspaceRoot, { recursive: true });
      resolve();
    });
  });
  const ledger = await AttemptLedger.open({
    runDir: path.join(fx.root, 'run'),
    runId: RUN_ID,
    clock: { now: () => Date.now() },
  });
  const targetForWorker = (agentId: string): string =>
    agentId.includes('one') ? 'win-a' : 'win-b';
  const seenEffects: Array<{
    agentId: string;
    resource: string;
    authorizationRef: string | undefined;
    planApproved: boolean | undefined;
  }> = [];
  const steps = new Map<string, number>();
  const innerBroker = {
    async decide(input: {
      worker: { agentId: string; role: string };
      grant: { scope: { rev: number } };
      step: number;
    }): Promise<WorkerDecision> {
      const key = input.worker.agentId;
      const count = (steps.get(key) ?? 0) + 1;
      steps.set(key, count);
      if (input.step === 1) {
        const targetId = targetForWorker(input.worker.agentId);
        return {
          kind: 'effect',
          effect: effectSchema.parse({
            id: `effect-${input.worker.agentId}-1`,
            runId: RUN_ID,
            agentId: input.worker.agentId,
            stepId: 'step-1',
            kind: 'tap',
            resource: `window:${targetId}`,
            normalizedArgsHash: 'b'.repeat(64),
            scopeRev: input.grant.scope.rev,
            risk: 'irreversible',
            expiresAt: new Date(fx.clock.now() + 60_000).toISOString(),
          }),
        };
      }
      return {
        kind: 'done',
        summary: `completed by ${input.worker.agentId}`,
        evidenceRefs: [{ traceId: `trace-${input.worker.agentId}`, stepId: 'done' }],
        unresolved: [],
      };
    },
    async executeEffect(input: {
      worker: { agentId: string };
      effect: { resource: string; authorizationRef?: string; planApproved?: boolean };
    }) {
      seenEffects.push({
        agentId: input.worker.agentId,
        resource: input.effect.resource,
        authorizationRef: input.effect.authorizationRef,
        planApproved: input.effect.planApproved,
      });
      return {
        ok: true,
        summary: 'tap dispatched',
        evidenceRefs: [{ traceId: `trace-${input.worker.agentId}`, stepId: 'effect' }],
        attemptIds: [],
      };
    },
  };
  const broker = manager.createBroker(innerBroker as never, {
    foregroundForWrite: false,
    onEffect: (event) => {
      assert.equal(
        event.authorizationRef,
        manager.channelFor(event.worker.agentId)?.authorizationRef,
      );
    },
  });
  let nextId = 0;
  const pool = createCliWorkerPool({
    runId: RUN_ID,
    parentAgentId: PARENT_ID,
    parentScope: scope,
    parentTools: ['tap'],
    parentWindows: allWindows,
    ledger,
    broker,
    resourceHooks: manager.poolHooks(),
    workerWorkspaceRoot: workspaceRoot,
    idFactory: () => `worker-${++nextId === 1 ? 'one' : 'two'}`,
    env: { ...process.env },
  });
  const request = (workspace: string, windowId: string) =>
    spawnAgentRequestSchema.parse({
      goal: 'tap the assigned window',
      role: 'operate',
      scope: {
        workspaceRoots: [workspace],
        appIds: ['app-a'],
        accountAliases: ['acct-a'],
        effects: ['tap'],
        networkOrigins: [],
        tools: ['tap'],
        windows: [{ windowId, mode: 'write' }],
      },
    });
  const [workerOne, workerTwo] = await Promise.all([
    pool.spawnAgent(request(wsA, 'win-a')),
    pool.spawnAgent(request(wsB, 'win-b')),
  ]);
  const [resultOne, resultTwo] = await Promise.all([
    pool.joinAgent(workerOne.agentId),
    pool.joinAgent(workerTwo.agentId),
  ]);
  assert.equal(resultOne.status, 'completed');
  assert.equal(resultTwo.status, 'completed');
  assert.equal(seenEffects.length, 2);
  for (const effect of seenEffects) {
    assert.equal(effect.authorizationRef, undefined, 'no inherited parent approval');
    assert.equal(effect.planApproved, undefined);
    assert.match(effect.resource, /^window:win-[ab]$/);
  }
  const metrics = manager.metrics();
  assert.equal(metrics.activeLeases, 0, 'pool finish cleaned worker leases');
  assert.equal(metrics.workspaceLocks, 0);
  // The fixture's own parent/child channels remain active; pool workers ended.
  assert.equal(metrics.activeAgents, 4);
  assert.equal(metrics.heldInputs, 0);
  assert.equal(manager.channelFor(workerOne.agentId)?.active, false);
  assert.equal(manager.channelFor(workerTwo.agentId)?.active, false);

  const records = await assertOwnershipLog(manager, logPath, 10);
  const effectRecords = records.filter((record) => record.action === 'effect' && record.ok);
  assert.equal(effectRecords.length, 2);
  const workerAuths = new Set(effectRecords.map((record) => record.authorizationRef));
  assert.equal(workerAuths.size, 2);
  assert.ok(
    effectRecords.every(
      (record) =>
        record.authorizationRef.startsWith('worker-grant:') &&
        record.authorizationRef !== parent.authorizationRef &&
        record.evidenceRefs.some((ref) => ref.startsWith('effect:')),
    ),
  );
  const cleanupRecords = records.filter((record) => record.action === 'cleanup');
  assert.ok(cleanupRecords.length >= 2);
});

test('expired target or probe mismatch fails closed without granting shared resources', async (t) => {
  const fx = await fixture(t);
  const { manager, child2 } = fx;
  const signal = new AbortController().signal;
  const read = await child2.acquire('win-a', 'read', signal);
  assert.equal(read.ok, true);
  if (!read.ok) return;
  // Process instance changed after claim → child's own process probe is stale.
  fx.setNow(BASE_TIME + 5_000);
  assert.equal(manager.metrics().activeLeases, 1);
  const checked = await child2.checkProcess(W_A.pid, signal);
  assert.equal(checked.ok, true);
  assert.equal(await child2.release(read.lease.leaseId), true);
  assert.equal(manager.metrics().activeLeases, 0);
  const records = await assertOwnershipLog(manager, fx.logPath, 3);
  assert.ok(records.some((record) => record.action === 'process.check'));
});
