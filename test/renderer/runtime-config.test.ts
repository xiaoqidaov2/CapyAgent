import './dom-setup.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { T } from '../../src/renderer/i18n/zh-CN.js';
import {
  checkModelBaseUrl,
  configuredModelFacts,
  discoveryReasonLabel,
  modelContextLabel,
  modelOutputLabel,
  runtimeConfigDraft,
  validateRuntimeConfigDraft,
} from '../../src/renderer/state/runtime-config.js';

const CONFIG: Record<string, unknown> = {
  executable: 'C:/Games/SlayTheSpire2/SlayTheSpire2.exe',
  gameProfilePath: 'C:/CapyAgent/game-profile.json',
  allowRoots: ['C:/Games/SlayTheSpire2'],
  hostIntegrity: 'high',
  recognizer: 'none',
  taskGoalType: 'custom',
  goalAssertions: [
    {
      kind: 'pixel',
      mode: 'point',
      color: '#7b1b15',
      region: { x: 0, y: 0, width: 1, height: 1 },
      point: { x: 0.05, y: 0.2 },
    },
  ],
  model: {
    baseUrl: 'https://api.deepseek.com',
    modelId: 'auto',
    apiKeyFile: 'C:/CapyAgent/model-key.txt',
  },
  modelTimeoutMs: 120_000,
  settleMs: 0,
  foreground: false,
};

test('prefill maps config document to editable draft', () => {
  const draft = runtimeConfigDraft(CONFIG);
  assert.equal(draft.executable, 'C:/Games/SlayTheSpire2/SlayTheSpire2.exe');
  assert.equal(draft.gameProfilePath, 'C:/CapyAgent/game-profile.json');
  assert.equal(draft.allowRoots, 'C:/Games/SlayTheSpire2');
  assert.equal(draft.modelBaseUrl, 'https://api.deepseek.com');
  assert.equal(draft.modelId, 'auto');
  assert.equal(draft.modelTimeoutSeconds, '120');
});

test('validation does not require manual executable/profile/assertion fields', () => {
  const draft = runtimeConfigDraft(null);
  const result = validateRuntimeConfigDraft(draft);
  assert.deepEqual(result.errors, {});
  assert.ok(result.config !== null);
  assert.equal('budget' in result.config, false);
  assert.equal('taskGoalType' in result.config, false);
  assert.equal('executable' in (result.config ?? {}), false);
  assert.equal('gameProfilePath' in (result.config ?? {}), false);
  assert.equal('goalAssertions' in (result.config ?? {}), false);
});

test('validation rejects malformed model timeout, settle time, and assertions', () => {
  const draft = {
    ...runtimeConfigDraft(CONFIG),
    goalAssertions: '{bad',
    modelTimeoutSeconds: '0',
    settleSeconds: '-1',
  };
  const result = validateRuntimeConfigDraft(draft);
  assert.equal(result.config, null);
  assert.equal(result.errors.goalAssertions, T.runtimeConfig.errors.goalAssertionsJson);
  assert.equal(result.errors.modelTimeoutSeconds, T.runtimeConfig.errors.modelTimeoutSeconds);
  assert.equal(result.errors.settleSeconds, T.runtimeConfig.errors.settleSeconds);
});

test('base URL policy permits direct HTTP loopback, but rejects remote HTTP and embedded userinfo', () => {
  assert.equal(checkModelBaseUrl('https://api.example/v1/').ok, true);
  assert.equal(checkModelBaseUrl('http://api.example/v1').ok, false);
  const loopback = checkModelBaseUrl('http://127.0.0.1:8080/v1/');
  assert.deepEqual(loopback, { ok: true, normalized: 'http://127.0.0.1:8080/v1' });
  const pastedLocal = checkModelBaseUrl(' 127.0.0.1:3425/v1/models ');
  assert.deepEqual(pastedLocal, { ok: true, normalized: 'http://127.0.0.1:3425/v1' });
  const userinfo = checkModelBaseUrl('https://user:pass@api.example/v1');
  assert.equal(userinfo.ok, false);
});

test('unknown facts stay unknown; no fake vendor limits or model defaults', () => {
  const facts = configuredModelFacts({ id: 'mystery-model' });
  assert.equal(facts.contextWindow.value, null);
  assert.equal(facts.contextWindow.source, 'unknown');
  assert.equal(facts.maxOutputTokens.value, null);
  assert.match(modelContextLabel(facts), /上下文未知/);
  assert.match(modelOutputLabel(facts), /最大输出未知/);
  assert.doesNotMatch(modelContextLabel(facts), /1,000,000|1M|65,536/);
  const configured = configuredModelFacts({
    id: 'm',
    contextWindowTokens: 8192,
    maxOutputTokens: 1024,
  });
  assert.equal(configured.contextWindow.source, 'configured');
  assert.match(modelContextLabel(configured), /8192/);
});

test('recommendation reasons have localized labels', () => {
  assert.match(discoveryReasonLabel('recommended:model-a'), /model-a/);
  assert.match(discoveryReasonLabel('verified_capabilities'), /验证/);
});

test('panel save preserves hand-written model limits instead of silently dropping them', () => {
  const draft = runtimeConfigDraft({
    ...CONFIG,
    model: {
      baseUrl: 'https://api.deepseek.com',
      modelId: 'auto',
      contextWindowTokens: 131072,
      maxOutputTokens: 8192,
    },
  });
  const result = validateRuntimeConfigDraft(draft);
  assert.deepEqual(result.errors, {});
  assert.deepEqual((result.config as { model: Record<string, unknown> }).model, {
    baseUrl: 'https://api.deepseek.com',
    modelId: 'auto',
    contextWindowTokens: 131072,
    maxOutputTokens: 8192,
  });
});
