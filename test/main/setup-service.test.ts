import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ConfigAuthority } from '../../src/app/config-authority.js';
import { MemoryCredentialVault } from '../../src/app/credential-vault.js';
import {
  createSetupService,
  type SetupCapabilityEvent,
} from '../../src/main/services/setup-service.js';
import type { Discovery, ModelChoiceView } from '../../src/model/discovery.js';
import { stageModelCredential } from '../../src/model/discovery.js';

function model(
  id: string,
  context = 128_000,
  output = 8192,
  status: 'candidate' | 'verified' = 'candidate',
): ModelChoiceView {
  return {
    id,
    name: `Model ${id}`,
    contextWindow: { value: context, source: 'reported' },
    maxOutputTokens: { value: output, source: 'reported' },
    imageInput: { value: true, source: 'reported' },
    tools: { value: true, source: 'reported' },
    pricing: { value: null, source: 'unknown' },
    cache: { value: null, source: 'unknown' },
    status,
  };
}

function discovery(overrides: Partial<Discovery> = {}): Discovery {
  return {
    revision: 1,
    status: 'ok',
    models: [model('model-a'), model('model-b')],
    recommendedId: 'model-b',
    reasons: ['recommended:model-b', 'stable_id_sort'],
    requestId: 'req-discovery',
    path: '/models',
    catalogReadable: true,
    usable: true,
    at: '2026-12-23T00:00:00.000Z',
    ...overrides,
  } as Discovery;
}

async function setup(senderId = 'win-1') {
  const root = await mkdtemp(path.join(tmpdir(), 'capyagent-setup-'));
  const authority = new ConfigAuthority(root, { vault: new MemoryCredentialVault() });
  const view = await authority.save(0, {
    apiKey: 'sk-setup-secret',
    endpoint: { baseUrl: 'https://a.example' },
  });
  const credentialId = stageModelCredential({
    apiKey: 'sk-setup-secret',
    baseUrl: 'https://a.example',
    endpointId: view.endpoint.id,
    revision: view.rev,
    senderId,
  });
  return { root, authority, view, credentialId };
}

test('first run: inspect real models/targets, confirm saves model limits and never exposes key or binding', async () => {
  const { root, authority, view, credentialId } = await setup();
  try {
    const events: SetupCapabilityEvent[] = [];
    const revoked: string[] = [];
    const service = createSetupService({
      authority,
      emit: (event) => events.push(event),
      discoverModels: async (input) => {
        assert.equal(input.baseUrl, view.endpoint.baseUrl);
        assert.equal(input.endpointId, view.endpoint.id);
        assert.equal(input.probe, true);
        assert.equal(input.probeModelId, 'model-b');
        return discovery();
      },
      inspectTargets: async () => ({
        status: 'missing',
        candidates: [],
        reason: 'launchable_unverified',
      }),
      inspectCapabilities: async () => [
        { kind: 'capture', status: 'unverified', source: 'none' },
        { kind: 'input', status: 'unverified', source: 'none' },
      ],
      revokeCredential: (id) => revoked.push(id),
    });
    const request = {
      credentialId,
      baseUrl: 'https://a.example:443/',
      intent: { goal: '整理工作区测试文件' },
      revision: view.rev,
      configRev: view.rev,
      probe: true,
      probeModelId: 'model-b',
    };
    await assert.rejects(
      () => service.inspect({ ...request, baseUrl: 'https://a.example/other' }, 'win-1'),
      { detail: 'credential_scope_mismatch' },
    );
    assert.equal(events.length, 0);
    const { jobId } = await service.inspect(request, 'win-1');
    await service.waitForIdle();
    const ready = events.find((event) => event.jobId === jobId && event.phase === 'ready');
    assert.ok(ready !== undefined);
    assert.deepEqual(
      ready.findings.models.map((entry) => entry.id),
      ['model-a', 'model-b'],
    );
    assert.equal(ready.findings.recommendedId, 'model-b');
    assert.equal(ready.findings.target?.status, 'missing');
    assert.equal(JSON.stringify(events).includes('sk-setup-secret'), false);

    const receipt = await service.confirm(
      {
        jobId,
        revision: view.rev,
        modelId: 'model-b',
        selection: 'auto',
        scope: {
          workspaceRoots: ['C:/repo'],
          appIds: [],
          accountAliases: [],
          effects: [],
          networkOrigins: [],
          rev: view.rev,
        },
        intent: { goal: '整理工作区测试文件' },
      },
      'win-1',
    );
    assert.equal(receipt.status, 'accepted');
    if (receipt.status === 'accepted') {
      assert.equal(receipt.value.modelId, 'model-b');
      assert.equal(receipt.value.selection, 'auto');
      assert.equal(receipt.value.limits.contextWindowTokens, 128_000);
      assert.equal(receipt.value.limits.maxOutputTokens, 8192);
      assert.equal('binding' in receipt.value, false);
    }
    assert.deepEqual(await authority.read(), receipt.status === 'accepted' ? receipt.value : null);
    assert.equal(revoked.includes(credentialId), true);
    assert.equal(service.jobs.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('RF1: A result arriving after B is discarded; stale config revision is rejected', async () => {
  const { root, authority, view, credentialId } = await setup();
  try {
    const events: SetupCapabilityEvent[] = [];
    const deferredA = Promise.withResolvers<Discovery>();
    let calls = 0;
    let readForConfirm: Promise<typeof view> | undefined;
    const service = createSetupService({
      authority: {
        read: () => readForConfirm ?? authority.read(),
        save: authority.save.bind(authority),
      },
      emit: (event) => events.push(event),
      discoverModels: async () => {
        calls += 1;
        if (calls === 1) return deferredA.promise;
        return discovery({ models: [model('model-b')], recommendedId: 'model-b' });
      },
      revokeCredential: () => undefined,
    });
    const a = await service.inspect(
      {
        credentialId,
        baseUrl: 'https://a.example',
        intent: { goal: '任务 A' },
        revision: view.rev,
        configRev: view.rev,
      },
      'win-1',
    );
    const b = await service.inspect(
      {
        credentialId,
        baseUrl: 'https://a.example',
        intent: { goal: '任务 B' },
        revision: view.rev,
        configRev: view.rev,
      },
      'win-1',
    );
    await service.waitForIdle();
    deferredA.resolve(discovery({ models: [model('model-a')], recommendedId: 'model-a' }));
    await service.waitForIdle();
    assert.equal(calls, 2);
    assert.equal(
      events.some((event) => event.jobId === a.jobId && event.phase === 'ready'),
      false,
    );
    assert.equal(
      events.some((event) => event.jobId === b.jobId && event.phase === 'ready'),
      true,
    );
    assert.equal(service.jobs.includes(a.jobId), false);
    const staleA = await service.confirm(
      {
        jobId: a.jobId,
        revision: view.rev,
        modelId: 'model-a',
        selection: 'auto',
        scope: {
          workspaceRoots: [],
          appIds: [],
          accountAliases: [],
          effects: [],
          networkOrigins: [],
          rev: view.rev,
        },
        intent: { goal: '任务 A' },
      },
      'win-1',
    );
    assert.equal(staleA.status, 'stale');

    const heldRead = Promise.withResolvers<typeof view>();
    readForConfirm = heldRead.promise;
    const confirmB = service.confirm(
      {
        jobId: b.jobId,
        revision: view.rev,
        modelId: 'model-b',
        selection: 'auto',
        scope: {
          workspaceRoots: [],
          appIds: [],
          accountAliases: [],
          effects: [],
          networkOrigins: [],
          rev: view.rev,
        },
        intent: { goal: '任务 B' },
      },
      'win-1',
    );
    service.cancelSender('win-1');
    heldRead.resolve(view);
    readForConfirm = undefined;
    assert.equal((await confirmB).status, 'stale');
    assert.equal((await authority.read()).rev, view.rev);

    await assert.rejects(
      () =>
        service.inspect(
          {
            credentialId,
            baseUrl: 'https://a.example',
            revision: view.rev - 1,
            configRev: view.rev - 1,
          },
          'win-1',
        ),
      /配置版本已变化/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('failed probe keeps catalog models and rejects confirm until a retry succeeds', async () => {
  const { root, authority, view, credentialId } = await setup();
  try {
    const events: SetupCapabilityEvent[] = [];
    let attempt = 0;
    const service = createSetupService({
      authority,
      emit: (event) => events.push(event),
      discoverModels: async () => {
        attempt += 1;
        if (attempt === 1) {
          return discovery({
            status: 'failed',
            models: [model('model-a')],
            recommendedId: 'model-a',
            errorCode: 'probe_rejected',
            message: 'probe rejected',
            actions: ['retry', 'change_key'],
            probe: {
              ok: false,
              modelId: 'model-a',
              requestId: 'req-probe',
              at: '2026-12-23T00:00:00.000Z',
              reasoning: { value: null, source: 'unknown' },
              tools: { value: null, source: 'unknown' },
              imageInput: { value: null, source: 'unknown' },
              costEstimate: { inputTokens: 10, outputTokens: 1, costUsd: null },
              latencyMs: 10,
              errorCode: 'probe_rejected',
              message: 'probe rejected',
              actions: ['retry'],
            },
          });
        }
        return discovery({
          models: [model('model-a', 8192, 1024, 'verified')],
          recommendedId: 'model-a',
          probe: {
            ok: true,
            modelId: 'model-a',
            requestId: 'req-probe-2',
            at: '2026-12-23T00:00:01.000Z',
            reasoning: { value: true, source: 'measured' },
            tools: { value: true, source: 'measured' },
            imageInput: { value: true, source: 'measured' },
            costEstimate: { inputTokens: 10, outputTokens: 1, costUsd: 0.0001 },
            latencyMs: 10,
            usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11, costUsd: 0.0001 },
          },
        });
      },
      revokeCredential: () => undefined,
    });
    const first = await service.inspect(
      {
        credentialId,
        baseUrl: 'https://a.example',
        intent: { goal: '打开记事本' },
        revision: view.rev,
        configRev: view.rev,
      },
      'win-1',
    );
    await service.waitForIdle();
    const failed = events.find((event) => event.jobId === first.jobId && event.phase === 'failed');
    assert.ok(failed !== undefined);
    assert.deepEqual(
      failed.findings.models.map((entry) => entry.id),
      ['model-a'],
    );
    assert.equal(
      failed.errors.some((error) => error.actions?.includes('retry') === true),
      true,
    );
    const rejected = await service.confirm(
      {
        jobId: first.jobId,
        revision: view.rev,
        modelId: 'model-a',
        selection: 'auto',
        scope: {
          workspaceRoots: [],
          appIds: [],
          accountAliases: [],
          effects: [],
          networkOrigins: [],
          rev: view.rev,
        },
        intent: { goal: '打开记事本' },
      },
      'win-1',
    );
    assert.equal(rejected.status, 'stale');

    const second = await service.inspect(
      {
        credentialId,
        baseUrl: 'https://a.example',
        intent: { goal: '打开记事本' },
        revision: view.rev,
        configRev: view.rev,
      },
      'win-1',
    );
    await service.waitForIdle();
    const accepted = await service.confirm(
      {
        jobId: second.jobId,
        revision: view.rev,
        modelId: 'model-a',
        selection: 'pinned',
        scope: {
          workspaceRoots: [],
          appIds: [],
          accountAliases: [],
          effects: [],
          networkOrigins: [],
          rev: view.rev,
        },
        intent: { goal: '打开记事本' },
      },
      'win-1',
    );
    assert.equal(accepted.status, 'accepted');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('cancel destroys the staged handle; ambiguous targets and empty intent are clarified before commit', async () => {
  const { root, authority, view, credentialId } = await setup();
  try {
    const revoked: string[] = [];
    const events: SetupCapabilityEvent[] = [];
    const service = createSetupService({
      authority,
      emit: (event) => events.push(event),
      discoverModels: async () => discovery(),
      inspectTargets: async () => ({
        status: 'ambiguous',
        candidates: [
          { id: 'window:1', kind: 'window', title: 'Same App', authorized: true, source: 'window' },
          { id: 'window:2', kind: 'window', title: 'Same App', authorized: true, source: 'window' },
        ],
        reason: 'multiple_windows_match',
      }),
      revokeCredential: (id) => revoked.push(id),
    });
    const ambiguous = await service.inspect(
      {
        credentialId,
        baseUrl: 'https://a.example',
        intent: { goal: '打开同一个应用' },
        revision: view.rev,
        configRev: view.rev,
      },
      'win-1',
    );
    await service.waitForIdle();
    const ready = events.find(
      (event) => event.jobId === ambiguous.jobId && event.phase === 'ready',
    );
    assert.ok(ready !== undefined);
    assert.equal(ready.findings.target?.status, 'ambiguous');
    assert.equal(ready.findings.target?.selected, undefined);
    const ambiguousReceipt = await service.confirm(
      {
        jobId: ambiguous.jobId,
        revision: view.rev,
        modelId: 'model-b',
        selection: 'auto',
        scope: {
          workspaceRoots: [],
          appIds: [],
          accountAliases: [],
          effects: [],
          networkOrigins: [],
          rev: view.rev,
        },
        intent: { goal: '打开同一个应用' },
      },
      'win-1',
    );
    assert.equal(ambiguousReceipt.status, 'rejected');
    if (ambiguousReceipt.status === 'rejected')
      assert.equal(ambiguousReceipt.code, 'target_ambiguous');

    const emptyIntent = await service.confirm(
      {
        jobId: ambiguous.jobId,
        revision: view.rev,
        modelId: 'model-b',
        selection: 'auto',
        scope: {
          workspaceRoots: [],
          appIds: [],
          accountAliases: [],
          effects: [],
          networkOrigins: [],
          rev: view.rev,
        },
        intent: { goal: '   ' },
      },
      'win-1',
    );
    assert.equal(emptyIntent.status, 'rejected');
    if (emptyIntent.status === 'rejected') assert.equal(emptyIntent.code, 'intent_required');

    await service.cancel({ jobId: ambiguous.jobId }, 'win-1');
    assert.equal(revoked.includes(credentialId), true);
    assert.equal(
      events.some((event) => event.phase === 'cancelled'),
      true,
    );
    const afterCancel = await service.confirm(
      {
        jobId: ambiguous.jobId,
        revision: view.rev,
        modelId: 'model-b',
        selection: 'auto',
        scope: {
          workspaceRoots: [],
          appIds: [],
          accountAliases: [],
          effects: [],
          networkOrigins: [],
          rev: view.rev,
        },
        intent: { goal: '打开同一个应用' },
      },
      'win-1',
    );
    assert.equal(afterCancel.status, 'stale');
    assert.equal((await authority.read()).rev, view.rev);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
