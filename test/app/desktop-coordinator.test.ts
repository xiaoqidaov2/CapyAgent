import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  DesktopCoordinator,
  type DesktopCoordinatorOptions,
  stableWindowSortKey,
} from '../../src/app/desktop-coordinator.js';
import type { Owner } from '../../src/contracts/execution.js';
import type { LeaseResult, WindowKey, WindowLease } from '../../src/contracts/run-context.js';
import { RunContext } from '../../src/core/run-context.js';
import {
  defaultLeaseDatabasePath,
  resetSharedWindowLeaseManager,
  sharedWindowLeaseManager,
} from '../../src/core/window-lease.js';
import { Win32ForegroundObserver } from '../../src/device/windows/win32-focus.js';

/**
 * T11: cross-run desktop resource leases and foreground arbitration.
 * Every coordinator here runs over a real SQLite file shared across two
 * "hosts" (GUI/CLI), never an in-memory Map.
 */

const BASE_TIME = Date.UTC(2026, 11, 23, 9, 0, 0);

const OWNER_A: Owner = { runId: 'run-a', agentId: 'main' };
const OWNER_B: Owner = { runId: 'run-b', agentId: 'main' };
const OWNER_C: Owner = { runId: 'run-c', agentId: 'sub-1' };

function windowKey(hwndHex: string, overrides: Partial<WindowKey> = {}): WindowKey {
  return {
    desktopId: 'desktop:test',
    pid: 4100,
    processStartedAt: '2026-12-23T08:00:00.000Z',
    hwndHex,
    generation: 0,
    accountScope: 'default',
    ...overrides,
  };
}

const W1 = windowKey('0x1001');
const W2 = windowKey('0x2002');
const W3 = windowKey('0x3003');

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'capy-leases-'));
  const dbPath = join(dir, 'leases.sqlite');
  let now = BASE_TIME;
  const clock = (): number => now;
  const made: DesktopCoordinator[] = [];
  const make = (extra: Partial<DesktopCoordinatorOptions> = {}): DesktopCoordinator => {
    const coordinator = new DesktopCoordinator({
      dbPath,
      clock,
      autoRenew: false,
      isProcessAlive: () => true,
      waitTimeoutMs: 200,
      pollIntervalMs: 5,
      ...extra,
    });
    made.push(coordinator);
    return coordinator;
  };
  t.after(async () => {
    for (const coordinator of made) {
      await coordinator.close().catch(() => undefined);
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    dbPath,
    make,
    advance: (ms: number): void => {
      now += ms;
    },
    setNow: (ms: number): void => {
      now = ms;
    },
    now: (): number => now,
  };
}

/**
 * Waiter tests exercise the real FCFS poll loop with a tiny poll interval and
 * injected fake lease clock; wall-clock waits here are only for the async
 * poll loop to observe queue order, so keep them short.
 */
function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

async function mustOk(promise: Promise<LeaseResult>): Promise<WindowLease> {
  const result = await promise;
  if (!result.ok) assert.fail(`expected lease, got ${result.code}`);
  return result.lease;
}

function mustOkSync(result: LeaseResult): WindowLease {
  if (!result.ok) assert.fail(`expected lease, got ${result.code}`);
  return result.lease;
}

test('twoRunsOneDesktop: reads share, writes exclude, other windows write in parallel, foreign release fails', async (t) => {
  const system = fixture(t);
  const gui = system.make();
  const cli = system.make();

  const readA = await mustOk(gui.acquire(OWNER_A, W1, 'read'));
  const readB = await mustOk(cli.acquire(OWNER_B, W1, 'read'));
  assert.notEqual(readA.leaseId, readB.leaseId);

  // Read-read share, but a write conflicts with existing readers.
  assert.deepEqual(await cli.acquire(OWNER_C, W1, 'write'), { ok: false, code: 'busy' });
  assert.equal(await cli.release(OWNER_B, readB.leaseId), true);
  assert.deepEqual(await cli.acquire(OWNER_C, W1, 'write'), { ok: false, code: 'busy' });

  assert.equal(await gui.release(OWNER_A, readA.leaseId), true);
  const writeA = await mustOk(gui.acquire(OWNER_A, W1, 'write'));
  // Other owner's read or write conflicts with A's write.
  assert.deepEqual(await cli.acquire(OWNER_B, W1, 'write'), { ok: false, code: 'busy' });
  assert.deepEqual(await cli.acquire(OWNER_B, W1, 'read'), { ok: false, code: 'busy' });

  // Different windows can be written in parallel; visible across SQLite hosts.
  const writeB = await mustOk(cli.acquire(OWNER_B, W2, 'write'));
  assert.equal(gui.list().length, 2);
  assert.equal(
    gui.list().some((lease) => lease.leaseId === writeB.leaseId),
    true,
  );

  // Foreign release must fail and leave the lease intact.
  assert.equal(await cli.release(OWNER_B, writeA.leaseId), false);
  assert.equal(await cli.release({ runId: 'run-b', agentId: 'other' }, writeA.leaseId), false);
  assert.equal((await gui.validate(OWNER_A, writeA.leaseId, W1)).ok, true);
  assert.equal(gui.holderOf(W1, 'write')?.leaseId, writeA.leaseId);

  // Server-issued ids are unpredictable and never caller-chosen.
  assert.notEqual(writeA.leaseId, writeB.leaseId);
  assert.equal(writeA.leaseId.includes('run-a'), false);

  assert.equal(await gui.release(OWNER_A, writeA.leaseId), true);
  assert.equal(await cli.release(OWNER_B, writeB.leaseId), true);
  assert.deepEqual(gui.list(), []);
});

test('failedSwitchKeepsOld: drain failure, conflict, or cancellation keeps old lease and device', async (t) => {
  const system = fixture(t);
  let failDrain = false;
  const drained: string[] = [];
  const gui = system.make({
    inputDrain: {
      async drain({ lease, reason }) {
        drained.push(`${reason}:${lease.windowKey.hwndHex}`);
        if (failDrain) throw new Error('drain failed');
      },
    },
  });
  const cli = system.make();

  const oldLease = await mustOk(gui.acquire(OWNER_A, W1, 'write'));
  const otherLease = await mustOk(cli.acquire(OWNER_B, W2, 'write'));

  // Conflict on target: old lease remains valid and usable.
  assert.deepEqual(await gui.switch(OWNER_A, oldLease.leaseId, W2, 'write'), {
    ok: false,
    code: 'busy',
  });
  assert.equal((await cli.validate(OWNER_A, oldLease.leaseId, W1)).ok, true);
  assert.equal(gui.holderOf(W1, 'write')?.leaseId, oldLease.leaseId);

  // Cancelled switch keeps old lease.
  const controller = new AbortController();
  controller.abort();
  assert.deepEqual(await gui.switch(OWNER_A, oldLease.leaseId, W3, 'write', controller.signal), {
    ok: false,
    code: 'cancelled',
  });
  assert.equal((await gui.validate(OWNER_A, oldLease.leaseId, W1)).ok, true);

  // Input drain failure before the transaction keeps old lease and device.
  failDrain = true;
  assert.deepEqual(await gui.switch(OWNER_A, oldLease.leaseId, W3, 'write'), {
    ok: false,
    code: 'busy',
  });
  assert.equal((await gui.validate(OWNER_A, oldLease.leaseId, W1)).ok, true);
  assert.deepEqual(drained.slice(-1), ['switch:0x1001']);
  failDrain = false;

  // Successful switch drains input first, issues a brand-new id, old id dies.
  assert.equal(await cli.release(OWNER_B, otherLease.leaseId), true);
  const switched = await mustOk(gui.switch(OWNER_A, oldLease.leaseId, W2, 'write'));
  assert.notEqual(switched.leaseId, oldLease.leaseId);
  assert.deepEqual(drained.slice(-1), ['switch:0x1001']);
  assert.equal(await gui.release(OWNER_A, oldLease.leaseId), false);
  assert.deepEqual(await gui.validate(OWNER_A, oldLease.leaseId, W1), {
    ok: false,
    code: 'stale',
  });
  assert.equal((await cli.validate(OWNER_A, switched.leaseId, W2)).ok, true);
  assert.equal(gui.holderOf(W1, 'write'), undefined);
  assert.equal(gui.holderOf(W2, 'write')?.leaseId, switched.leaseId);
});

test('generation: same PID/HWND with a new generation or start time cannot reuse a lease', async (t) => {
  const system = fixture(t);
  const hostA = system.make();
  const hostB = system.make();

  const lease = await mustOk(hostA.acquire(OWNER_A, W1, 'write'));
  const rebuilt = windowKey('0x1001', { generation: W1.generation + 1 });

  // Dispatch with the old lease against the recreated window is stale.
  assert.deepEqual(await hostB.validate(OWNER_A, lease.leaseId, rebuilt), {
    ok: false,
    code: 'stale',
  });
  // Old lease id is gone; the new generation can be claimed by another run.
  assert.deepEqual(await hostA.validate(OWNER_A, lease.leaseId, W1), {
    ok: false,
    code: 'stale',
  });
  const newLease = await mustOk(hostB.acquire(OWNER_B, rebuilt, 'write'));
  assert.equal(newLease.windowKey.generation, 1);

  // Reused PID + HWND with a different process start time is a new instance.
  const reusedPid = windowKey('0x1001', {
    pid: rebuilt.pid,
    processStartedAt: '2026-12-23T08:30:00.000Z',
    generation: 0,
  });
  assert.deepEqual(await hostA.validate(OWNER_B, newLease.leaseId, reusedPid), {
    ok: false,
    code: 'stale',
  });
  const revived = await mustOk(hostA.acquire(OWNER_A, reusedPid, 'write'));
  assert.notEqual(revived.leaseId, newLease.leaseId);
});

test('leases: 30s TTL, 10s renewal, dead process and clock anomaly revoke immediately', async (t) => {
  const system = fixture(t);
  let alive = true;
  const host = system.make({ isProcessAlive: () => alive, ttlMs: 30_000, renewIntervalMs: 10_000 });

  const lease = await mustOk(host.acquire(OWNER_A, W1, 'write'));
  assert.equal(lease.expiresAt, new Date(BASE_TIME + 30_000).toISOString());

  system.advance(10_000);
  assert.equal(host.leases.renewOwned(), 1);
  const renewed = await host.renew(OWNER_A, lease.leaseId);
  assert.equal(renewed.ok, true);
  if (!renewed.ok) return;
  assert.equal(renewed.lease.expiresAt, new Date(BASE_TIME + 40_000).toISOString());

  system.advance(29_999);
  assert.equal((await host.validate(OWNER_A, lease.leaseId, W1)).ok, true);
  system.advance(1);
  assert.deepEqual(await host.validate(OWNER_A, lease.leaseId, W1), {
    ok: false,
    code: 'stale',
  });
  assert.deepEqual(host.list(), []);

  // Process death sweeps the lease even before TTL.
  const dyingLease = await mustOk(host.acquire(OWNER_B, W2, 'write'));
  alive = false;
  assert.deepEqual(host.list(), []);
  assert.deepEqual(await host.validate(OWNER_B, dyingLease.leaseId, W2), {
    ok: false,
    code: 'stale',
  });
  alive = true;

  // Clock moving backwards invalidates every outstanding lease.
  const current = system.now();
  const clockLease = await mustOk(host.acquire(OWNER_A, W3, 'write'));
  system.setNow(current - 5_000);
  assert.deepEqual(host.list(), []);
  assert.deepEqual(await host.validate(OWNER_A, clockLease.leaseId, W3), {
    ok: false,
    code: 'stale',
  });
});

test('waiters: FCFS order, cancellable wait, and 5s-style timeout returns busy', async (t) => {
  const system = fixture(t);
  const holder = system.make();
  const waiter1 = system.make();
  const waiter2 = system.make();

  const held = await mustOk(holder.acquire(OWNER_A, W1, 'write'));
  const order: string[] = [];
  const p1 = waiter1.acquire(OWNER_B, W1, 'write').then((result) => {
    if (result.ok) order.push('B');
    return result;
  });
  await sleep(8);
  const p2 = waiter2.acquire(OWNER_C, W1, 'write').then((result) => {
    if (result.ok) order.push('C');
    return result;
  });
  await sleep(8);
  assert.deepEqual(order, []);
  assert.equal(await holder.release(OWNER_A, held.leaseId), true);

  const first = await p1;
  assert.equal(first.ok, true);
  if (!first.ok) return;
  await sleep(15);
  assert.deepEqual(order, ['B']);
  assert.equal(await waiter1.release(OWNER_B, first.lease.leaseId), true);
  const second = await p2;
  assert.equal(second.ok, true);
  if (!second.ok) return;
  assert.deepEqual(order, ['B', 'C']);
  assert.equal(await waiter2.release(OWNER_C, second.lease.leaseId), true);

  // Cancellation while queued removes the waiter and does not block others.
  const lock = await mustOk(holder.acquire(OWNER_A, W1, 'write'));
  const controller = new AbortController();
  const cancelled = waiter1.acquire(OWNER_B, W1, 'write', controller.signal);
  const survivor = waiter2.acquire(OWNER_C, W1, 'write');
  await sleep(8);
  controller.abort();
  assert.deepEqual(await cancelled, { ok: false, code: 'cancelled' });
  assert.equal(await holder.release(OWNER_A, lock.leaseId), true);
  const survived = await survivor;
  assert.equal(survived.ok, true);
  if (survived.ok) await waiter2.release(OWNER_C, survived.lease.leaseId);

  // Timeout returns busy without granting or leaking a waiter.
  const timeoutHost = system.make({ waitTimeoutMs: 25 });
  const blocking = await mustOk(holder.acquire(OWNER_A, W2, 'write'));
  const started = Date.now();
  assert.deepEqual(await timeoutHost.acquire(OWNER_B, W2, 'write'), { ok: false, code: 'busy' });
  assert.equal(Date.now() - started >= 15, true);
  assert.equal(holder.list().length, 1);
  assert.equal(await holder.release(OWNER_A, blocking.leaseId), true);
});

test('foreground: one executor per desktop, focus rechecked before grant and dispatch, never stolen', async (t) => {
  const system = fixture(t);
  let current: string | null = W1.hwndHex;
  let calls = 0;
  const foregroundQueries: string[] = [];
  const port = {
    async currentForeground(): Promise<string | null> {
      calls += 1;
      foregroundQueries.push(String(current));
      return current;
    },
  };
  const gui = system.make({ foreground: port });
  const cli = system.make({ foreground: port });

  const leaseA = await mustOk(gui.acquire(OWNER_A, W1, 'write'));
  const leaseB = await mustOk(cli.acquire(OWNER_B, W2, 'write'));
  const readC = await mustOk(cli.acquire(OWNER_C, W3, 'read'));

  // Grant checks focus first, then claims the single desktop token.
  const granted = await gui.acquireForeground(OWNER_A, leaseA.leaseId, W1);
  assert.equal(granted.ok, true);
  assert.equal(gui.foregroundHolder('desktop:test')?.leaseId, leaseA.leaseId);
  const verified = await gui.verifyForeground(OWNER_A, leaseA.leaseId, W1);
  assert.equal(verified.ok, true);
  if (verified.ok) assert.equal(verified.lease.leaseId, leaseA.leaseId);

  // Another host matching its own focus cannot take the foreground from A.
  current = W2.hwndHex;
  assert.deepEqual(await cli.acquireForeground(OWNER_B, leaseB.leaseId, W2), {
    ok: false,
    code: 'busy',
  });

  // User switches away before dispatch: stop immediately and drop the token.
  assert.deepEqual(await gui.verifyForeground(OWNER_A, leaseA.leaseId, W1), {
    ok: false,
    code: 'stale',
  });
  assert.equal(gui.foregroundHolder('desktop:test'), undefined);

  // Focus mismatch before grant is stale; read leases cannot own foreground.
  current = W2.hwndHex;
  assert.deepEqual(await gui.acquireForeground(OWNER_A, leaseA.leaseId, W1), {
    ok: false,
    code: 'stale',
  });
  assert.deepEqual(await cli.acquireForeground(OWNER_C, readC.leaseId, W3), {
    ok: false,
    code: 'denied',
  });

  // Pre-dispatch focus change stops the action and releases the token.
  current = W1.hwndHex;
  let actionCalls = 0;
  let localQueries = 0;
  const grantThenSwitch = {
    async currentForeground(): Promise<string | null> {
      localQueries += 1;
      return localQueries === 1 ? W1.hwndHex : W3.hwndHex;
    },
  };
  const switching = system.make({ foreground: grantThenSwitch });
  const withResult = await switching.withForeground(
    { owner: OWNER_A, leaseId: leaseA.leaseId, windowKey: W1 },
    async () => {
      actionCalls += 1;
      return 'sent';
    },
  );
  assert.deepEqual(withResult, { ok: false, code: 'stale' });
  assert.equal(actionCalls, 0);
  assert.equal(switching.foregroundHolder('desktop:test'), undefined);

  // Focus query failure fails closed.
  const failing = system.make({
    foreground: {
      async currentForeground(): Promise<string | null> {
        throw new Error('query unavailable');
      },
    },
  });
  assert.deepEqual(await failing.acquireForeground(OWNER_A, leaseA.leaseId, W1), {
    ok: false,
    code: 'stale',
  });

  // Releasing the lease clears foreground ownership; port only observed focus.
  current = W1.hwndHex;
  assert.equal((await cli.acquireForeground(OWNER_A, leaseA.leaseId, W1)).ok, true);
  assert.equal(await cli.release(OWNER_A, leaseA.leaseId), true);
  assert.equal(cli.foregroundHolder('desktop:test'), undefined);
  assert.equal(calls > 0, true);
});

test('acquireMany: stable key order and all-or-nothing rollback on conflict', async (t) => {
  const system = fixture(t);
  const hostA = system.make();
  const hostB = system.make();

  const sorted = [W2, W1, W3].sort((a, b) =>
    stableWindowSortKey(a) < stableWindowSortKey(b) ? -1 : 1,
  );
  assert.deepEqual(
    sorted.map((key) => key.hwndHex),
    ['0x1001', '0x2002', '0x3003'],
  );

  const batch = await hostA.acquireMany(OWNER_A, [
    { key: W2, mode: 'write' },
    { key: W1, mode: 'write' },
  ]);
  assert.equal(batch.ok, true);
  if (!batch.ok) return;
  assert.deepEqual(
    batch.leases.map((lease) => lease.windowKey.hwndHex),
    ['0x1001', '0x2002'],
  );
  assert.equal(await hostA.releaseOwner(OWNER_A), 2);

  // B holds W2; A's batch acquires W1 then fails W2 and rolls W1 back.
  const held = await mustOk(hostB.acquire(OWNER_B, W2, 'write'));
  assert.deepEqual(
    await hostA.acquireMany(OWNER_A, [
      { key: W2, mode: 'write' },
      { key: W1, mode: 'write' },
    ]),
    { ok: false, code: 'busy' },
  );
  assert.deepEqual(
    hostA.list().map((lease) => lease.leaseId),
    [held.leaseId],
  );
  assert.equal(await hostB.release(OWNER_B, held.leaseId), true);
});

test('RunContexts share one coordinator lease table and release keeps snapshot consistent', async (t) => {
  const system = fixture(t);
  const coordinator = system.make();
  const ctxA = new RunContext({ runId: 'run-a', mode: 'window', leases: coordinator.leases });
  const ctxB = new RunContext({ runId: 'run-b', mode: 'window', coordinator });
  const binding = {
    bindingId: 'binding-1',
    hwndHex: W1.hwndHex,
    pid: W1.pid,
    processStartedAt: W1.processStartedAt,
    title: 'Test',
    className: 'TestWindow',
    processName: 'test.exe',
    clientArea: { width: 800, height: 600 },
    dpi: 96,
    windowMode: 'windowed' as const,
    minimized: false,
    boundAt: W1.processStartedAt,
  };
  ctxA.attachBinding(binding, W1);
  ctxB.attachBinding(binding, W1);

  const leaseA = mustOkSync(ctxA.acquireLease({ mode: 'write' }));
  assert.deepEqual(ctxB.acquireLease({ mode: 'write' }), { ok: false, code: 'busy' });
  assert.equal(ctxB.acquireLease({ mode: 'read' }).ok, false);
  assert.equal(ctxA.validateLease(leaseA.leaseId).ok, true);
  assert.equal(ctxA.snapshot(new Date(BASE_TIME).toISOString()).leases.length, 1);

  assert.equal(ctxA.releaseOwner(), 1);
  const leaseB = mustOkSync(ctxB.acquireLease({ mode: 'read' }));
  assert.equal(ctxB.releaseOwner(), 1);
  assert.equal(leaseB.leaseId.length > 0, true);
  assert.deepEqual(coordinator.list(), []);
});

test('shared manager and user-scoped database path are stable across hosts', () => {
  resetSharedWindowLeaseManager();
  const shared = sharedWindowLeaseManager();
  assert.equal(sharedWindowLeaseManager(), shared);
  resetSharedWindowLeaseManager();

  const winEnv = {
    LOCALAPPDATA: 'C:\\Users\\capy\\AppData\\Local',
  } as NodeJS.ProcessEnv;
  const winPath = defaultLeaseDatabasePath(winEnv, 'win32');
  assert.equal(winPath, 'C:\\Users\\capy\\AppData\\Local\\CapyAgent\\leases.sqlite');
  // Not split by workspace or --root: same user env yields the same fixed path.
  assert.equal(defaultLeaseDatabasePath(winEnv, 'win32'), winPath);
  assert.equal(
    defaultLeaseDatabasePath(
      {
        LOCALAPPDATA: 'C:\\Users\\capy\\AppData\\Local',
        XDG_STATE_HOME: 'C:\\ignored',
      } as NodeJS.ProcessEnv,
      'win32',
    ),
    winPath,
  );
});

test('Win32ForegroundObserver observes focus only and never steals it', async () => {
  let script = '';
  const observer = new Win32ForegroundObserver({
    platform: 'win32',
    runPowerShell: async (value) => {
      script = value;
      return {
        exitCode: 0,
        stdout: '\n{"foreground":"0x00001001"}\n',
        stderr: '',
        timedOut: false,
      };
    },
  });
  assert.equal(await observer.currentForeground(), '0x00001001');
  assert.match(script, /GetForegroundWindow/);
  assert.doesNotMatch(script, /AttachThreadInput|SetForegroundWindow|BringWindowToTop/);

  const zero = new Win32ForegroundObserver({
    platform: 'win32',
    runPowerShell: async () => ({
      exitCode: 0,
      stdout: '{"foreground":"0x00000000"}\n',
      stderr: '',
      timedOut: false,
    }),
  });
  assert.equal(await zero.currentForeground(), null);

  const linux = new Win32ForegroundObserver({
    platform: 'linux',
    runPowerShell: async () => {
      assert.fail('must not start a host on non-Windows');
    },
  });
  assert.equal(await linux.currentForeground(), null);
  await observer.close();
  await zero.close();
  await linux.close();
});
