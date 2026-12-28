import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DesktopCoordinator } from '../../src/app/desktop-coordinator.js';
import type { WindowBinding } from '../../src/contracts/device.js';
import type { Owner } from '../../src/contracts/execution.js';
import type { WindowKey } from '../../src/contracts/run-context.js';
import {
  FRAME_OBSERVATION_TTL_MS,
  MAX_ACTIVE_OBSERVATIONS,
  WORKSPACE_OBSERVATION_TTL_MS,
} from '../../src/contracts/run-context.js';
import { observationSemanticDigest, RunContext } from '../../src/core/run-context.js';

const NOW = Date.parse('2026-12-23T00:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();
const OWNER_A: Owner = { runId: 'run-a', agentId: 'main' };
const OWNER_B: Owner = { runId: 'run-b', agentId: 'main' };

function key(hwndHex: string, generation = 0): WindowKey {
  return {
    desktopId: 'desktop:test',
    pid: 1000,
    processStartedAt: '2026-12-23T00:00:00.000Z',
    hwndHex,
    generation,
    accountScope: 'default',
  };
}

function binding(hwndHex: string, bindingId = `binding-${hwndHex}`): WindowBinding {
  return {
    bindingId,
    hwndHex,
    pid: 1000,
    processStartedAt: '2026-12-23T00:00:00.000Z',
    title: 'Mock Window',
    className: 'MockWindow',
    processName: 'mock.exe',
    clientArea: { width: 960, height: 720 },
    dpi: 96,
    windowMode: 'windowed',
    minimized: false,
    boundAt: '2026-12-23T00:00:00.000Z',
  };
}

async function makeCoordinator(root: string): Promise<DesktopCoordinator> {
  return new DesktopCoordinator({
    dbPath: join(root, 'leases.sqlite'),
    clock: () => NOW,
    isProcessAlive: () => true,
  });
}

test('RunContext keeps at most 64 active observations and preserves expired ones only for trace', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'capyagent-context-'));
  const coordinator = await makeCoordinator(root);
  t.after(async () => {
    await coordinator.close();
    await rm(root, { recursive: true, force: true });
  });
  const context = new RunContext({
    runId: 'run-a',
    mode: 'work',
    owner: OWNER_A,
    coordinator,
    scopeRev: 3,
  });

  for (let index = 0; index < MAX_ACTIVE_OBSERVATIONS + 8; index += 1) {
    context.recordObservation({
      kind: 'terminal',
      label: 'shell',
      summary: `step ${index}`,
      capturedAt: iso(NOW),
      ttlMs: WORKSPACE_OBSERVATION_TTL_MS,
      metadata: { owner: OWNER_A, scopeRev: 3 },
    });
  }
  const active = context.activeObservations(iso(NOW));
  assert.equal(active.length, MAX_ACTIVE_OBSERVATIONS);
  assert.equal(active[0]?.id, 'obs-9');
  assert.equal(active.at(-1)?.id, `obs-${MAX_ACTIVE_OBSERVATIONS + 8}`);
  const stale = context.staleObservations(iso(NOW));
  assert.equal(stale.length, 8);
  assert.equal(context.allObservations().length, MAX_ACTIVE_OBSERVATIONS + 8);

  // Frame/input observations are capped at 2 seconds even when a caller asks 30s.
  const frame = context.recordObservation({
    kind: 'window_frame',
    summary: 'frame',
    capturedAt: iso(NOW),
    ttlMs: 30_000,
    evidence: { frameSha256: 'a'.repeat(64) },
    metadata: { owner: OWNER_A, scopeRev: 3, generation: 2, envDigest: 'env-1' },
  });
  assert.equal(Date.parse(frame.expiresAt ?? '') - NOW, FRAME_OBSERVATION_TTL_MS);
  assert.equal(
    context.activeObservations(iso(NOW + 2_001)).some((o) => o.id === frame.id),
    false,
  );
  assert.equal(
    context.allObservations().some((o) => o.id === frame.id),
    true,
  );
});

test('RunContext stores multiple bindings per owner/lease and isolates generations', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'capyagent-context-bind-'));
  const coordinator = await makeCoordinator(root);
  t.after(async () => {
    await coordinator.close();
    await rm(root, { recursive: true, force: true });
  });
  const contextA = new RunContext({
    runId: 'run-a',
    mode: 'work',
    owner: OWNER_A,
    coordinator,
    scopeRev: 4,
  });
  const contextB = new RunContext({
    runId: 'run-b',
    mode: 'work',
    owner: OWNER_B,
    coordinator,
    scopeRev: 4,
  });
  const leaseA = await coordinator.acquire(OWNER_A, key('0x1001', 1), 'write', undefined, {
    scopeRev: 4,
  });
  const leaseB = await coordinator.acquire(OWNER_B, key('0x2002', 2), 'write', undefined, {
    scopeRev: 4,
  });
  assert.ok(leaseA.ok && leaseB.ok);
  contextA.bindLease(leaseA.lease, binding('0x1001'), {
    targetId: 'tgt-a',
    envDigest: 'env-a',
  });
  contextB.bindLease(leaseB.lease, binding('0x2002'), {
    targetId: 'tgt-b',
    envDigest: 'env-b',
  });

  assert.equal(contextA.activeBindings().length, 1);
  assert.equal(contextB.activeBindings().length, 1);
  assert.equal(contextA.leaseBinding(leaseA.lease.leaseId)?.windowKey.hwndHex, '0x1001');
  assert.equal(contextB.leaseBinding(leaseB.lease.leaseId)?.windowKey.generation, 2);
  assert.equal(contextA.leaseBinding(leaseB.lease.leaseId), undefined);
  assert.equal(contextA.validateLease(leaseA.lease.leaseId).ok, true);
  assert.equal(contextB.validateLease(leaseB.lease.leaseId).ok, true);
  assert.equal(contextA.validateLease(leaseB.lease.leaseId).ok, false);

  // Releasing one owner never releases the other's lease or binding.
  assert.equal(await contextA.dispose(), 1);
  assert.equal(contextA.leaseBinding(leaseA.lease.leaseId), undefined);
  assert.equal(contextB.validateLease(leaseB.lease.leaseId).ok, true);
});

test('revalidation refreshes equivalent frames and invalidates changed effect/scope/workspace', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'capyagent-context-revalidate-'));
  const coordinator = await makeCoordinator(root);
  t.after(async () => {
    await coordinator.close();
    await rm(root, { recursive: true, force: true });
  });
  const context = new RunContext({
    runId: 'run-a',
    mode: 'work',
    owner: OWNER_A,
    coordinator,
    scopeRev: 7,
  });
  const lease = await coordinator.acquire(OWNER_A, key('0x3003', 5), 'write', undefined, {
    scopeRev: 7,
  });
  assert.ok(lease.ok);
  context.bindLease(lease.lease, binding('0x3003'), { targetId: 'tgt-3', envDigest: 'env-3' });
  const semantic = { anchors: [{ label: 'Settings', point: { x: 0.4, y: 0.3 } }], ocr: [] };
  const observation = context.recordObservation({
    kind: 'window_frame',
    label: 'lease',
    summary: 'frame A',
    capturedAt: iso(NOW),
    ttlMs: 30_000,
    evidence: { frameSha256: 'b'.repeat(64) },
    data: semantic,
    metadata: {
      owner: OWNER_A,
      leaseId: lease.lease.leaseId,
      targetId: 'tgt-3',
      scopeRev: 7,
      generation: 5,
      evidenceHash: 'b'.repeat(64),
      envDigest: 'env-3',
      semanticDigest: observationSemanticDigest(semantic),
      actionDigest: 'action-A',
    },
  });
  assert.equal(context.observationRefOf(observation).leaseId, lease.lease.leaseId);
  assert.equal(context.observationRefOf(observation).generation, 5);

  // Three seconds later the old frame expired; equivalent semantics refresh only the ref.
  const refreshed = context.revalidateObservation(observation.id, {
    now: iso(NOW + 3_000),
    owner: OWNER_A,
    leaseId: lease.lease.leaseId,
    windowKey: key('0x3003', 5),
    envDigest: 'env-3',
    actionDigest: 'action-A',
    evidenceHash: 'c'.repeat(64),
    data: semantic,
  });
  assert.equal(refreshed.ok, true);
  if (refreshed.ok) {
    assert.equal(refreshed.status, 'refreshed');
    assert.notEqual(refreshed.observation.id, observation.id);
    assert.equal(refreshed.ref.evidenceHash, 'c'.repeat(64));
    assert.equal(refreshed.ref.expiresAt, iso(NOW + 3_000 + FRAME_OBSERVATION_TTL_MS));
  }
  assert.equal(
    context.activeObservations(iso(NOW + 3_000)).some((o) => o.id === observation.id),
    false,
  );
  assert.equal(
    context.staleObservations(iso(NOW + 3_000)).some((o) => o.id === observation.id),
    true,
  );

  const currentId = refreshed.ok ? refreshed.observation.id : observation.id;
  const changedEffect = context.revalidateObservation(currentId, {
    now: iso(NOW + 3_100),
    owner: OWNER_A,
    leaseId: lease.lease.leaseId,
    actionDigest: 'action-B',
    data: semantic,
  });
  assert.equal(changedEffect.ok, false);
  if (!changedEffect.ok) assert.equal(changedEffect.status, 'effect_changed');

  const changedSemantics = context.revalidateObservation(currentId, {
    now: iso(NOW + 3_100),
    owner: OWNER_A,
    leaseId: lease.lease.leaseId,
    data: { anchors: [{ label: 'Other', point: { x: 0.1, y: 0.1 } }], ocr: [] },
  });
  assert.equal(changedSemantics.ok, false);
  if (!changedSemantics.ok) assert.equal(changedSemantics.status, 'semantic_changed');

  const changedGeneration = context.revalidateObservation(currentId, {
    now: iso(NOW + 3_100),
    owner: OWNER_A,
    leaseId: lease.lease.leaseId,
    windowKey: key('0x3003', 6),
  });
  assert.equal(changedGeneration.ok, false);
  if (!changedGeneration.ok) assert.equal(changedGeneration.status, 'generation_changed');

  const changedEnv = context.revalidateObservation(currentId, {
    now: iso(NOW + 3_100),
    owner: OWNER_A,
    leaseId: lease.lease.leaseId,
    envDigest: 'env-4',
  });
  assert.equal(changedEnv.ok, false);
  if (!changedEnv.ok) assert.equal(changedEnv.status, 'environment_changed');

  const workspaceObs = context.recordObservation({
    kind: 'file',
    summary: 'v1',
    capturedAt: iso(NOW),
    data: { version: 'v1' },
    metadata: {
      owner: OWNER_A,
      scopeRev: 7,
      workspaceVersion: 'v1',
    },
  });
  const changedWorkspace = context.revalidateObservation(workspaceObs.id, {
    now: iso(NOW + 1_000),
    owner: OWNER_A,
    workspaceVersion: 'v2',
  });
  assert.equal(changedWorkspace.ok, false);
  if (!changedWorkspace.ok) assert.equal(changedWorkspace.status, 'workspace_changed');

  const wrongScope = context.revalidateObservation(currentId, {
    now: iso(NOW + 3_100),
    owner: OWNER_A,
    scopeRev: 8,
  });
  assert.equal(wrongScope.ok, false);
  if (!wrongScope.ok) assert.equal(wrongScope.status, 'scope_changed');

  const wrongOwner = context.revalidateObservation(currentId, {
    now: iso(NOW + 3_100),
    owner: OWNER_B,
  });
  assert.equal(wrongOwner.ok, false);
  if (!wrongOwner.ok) assert.equal(wrongOwner.status, 'owner_mismatch');
});
