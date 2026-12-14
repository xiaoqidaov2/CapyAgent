import './dom-setup.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { T } from '../../src/renderer/i18n/zh-CN.js';
import {
  DEFAULT_RUNTIME_BUDGET,
  providerForBaseUrl,
  runtimeConfigDraft,
  validateRuntimeConfigDraft,
} from '../../src/renderer/state/runtime-config.js';

/** 运行配置草稿：文档 ⇄ 表单、逐字段校验与预算单位换算（NFR-09 文案走字典）。 */

const CONFIG: Record<string, unknown> = {
  executable: 'C:/Games/SlayTheSpire2/SlayTheSpire2.exe',
  executableArgs: ['--windowed', '--skip-intro'],
  gameProfilePath: 'C:/LingYi/game-profile.json',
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
    endpointId: 'local-endpoint',
    modelId: 'auto',
    apiKeyFile: 'C:/LingYi/model-key.txt',
  },
  budget: {
    maxSteps: 9,
    maxDurationMs: 120_000,
    maxTokens: 9_000,
    maxCost: { amount: 1.5, currency: 'USD' },
  },
  modelTimeoutMs: 120_000,
  settleMs: 0,
  foreground: false,
};

test('预填：配置文档映射到表单，数组逐行、断言 JSON、预算换单位', () => {
  const draft = runtimeConfigDraft(CONFIG);
  assert.equal(draft.executable, 'C:/Games/SlayTheSpire2/SlayTheSpire2.exe');
  assert.equal(draft.executableArgs, '--windowed\n--skip-intro');
  assert.equal(draft.gameProfilePath, 'C:/LingYi/game-profile.json');
  assert.equal(draft.allowRoots, 'C:/Games/SlayTheSpire2');
  assert.equal(draft.hostIntegrity, 'high');
  assert.equal(draft.recognizer, 'none');
  assert.equal(draft.goalAssertions, JSON.stringify(CONFIG.goalAssertions, null, 2));
  assert.equal(draft.modelProvider, 'deepseek');
  assert.equal(draft.modelBaseUrl, 'https://api.deepseek.com');
  assert.equal(draft.modelEndpointId, 'local-endpoint');
  assert.equal(draft.modelId, 'auto');
  assert.equal(draft.apiKeyFile, 'C:/LingYi/model-key.txt');
  assert.equal(draft.modelTimeoutSeconds, '120');
  assert.equal(draft.maxSteps, '9');
  assert.equal(draft.maxDurationMinutes, '2');
  assert.equal(draft.maxTokens, '9000');
  assert.equal(draft.maxCostUsd, '1.5');
  assert.equal(draft.settleSeconds, '0');
  assert.equal(draft.foreground, false);
});

test('预填：缺配置给安全默认值（不伪造路径）', () => {
  const draft = runtimeConfigDraft(null);
  assert.equal(draft.executable, '');
  assert.equal(draft.gameProfilePath, '');
  assert.equal(draft.goalAssertions, '');
  assert.equal(draft.hostIntegrity, 'medium');
  assert.equal(draft.recognizer, 'maa');
  assert.equal(draft.taskGoalType, 'custom');
  assert.equal(draft.modelTimeoutSeconds, '');
  assert.equal(draft.maxSteps, String(DEFAULT_RUNTIME_BUDGET.maxSteps));
  assert.equal(draft.maxDurationMinutes, '10');
  assert.equal(draft.maxTokens, String(DEFAULT_RUNTIME_BUDGET.maxTokens));
  assert.equal(draft.maxCostUsd, '');
  assert.equal(draft.settleSeconds, '');
  assert.equal(draft.foreground, false);
});

test('模型服务：自定义地址被视为自定义提供方', () => {
  const draft = runtimeConfigDraft({
    ...CONFIG,
    model: { ...(CONFIG.model as Record<string, unknown>), baseUrl: 'https://example.com/v1' },
  });
  assert.equal(draft.modelProvider, 'custom');
  assert.equal(draft.modelBaseUrl, 'https://example.com/v1');
  assert.equal(providerForBaseUrl(''), 'deepseek');
  assert.equal(providerForBaseUrl('https://api.deepseek.com/'), 'deepseek');
  assert.equal(providerForBaseUrl('https://example.com/v1'), 'custom');
});

test('提交：合法草稿生成配置对象，空模型/空根目录键略去、断言解析回 JSON', () => {
  const draft = runtimeConfigDraft(CONFIG);
  const result = validateRuntimeConfigDraft({
    ...draft,
    allowRoots: '',
    modelBaseUrl: '',
    modelEndpointId: '',
    modelId: '',
    apiKeyFile: ' ',
    modelTimeoutSeconds: '',
    settleSeconds: '',
  });
  assert.deepEqual(result.errors, {});
  assert.ok(result.config !== null);
  assert.deepEqual(result.config.goalAssertions, CONFIG.goalAssertions);
  assert.equal('model' in result.config, false);
  assert.equal('allowRoots' in result.config, false);
  assert.equal('settleMs' in result.config, false);
  assert.equal('modelTimeoutMs' in result.config, false);
  assert.deepEqual(result.config.budget, {
    maxSteps: 9,
    maxDurationMs: 120_000,
    maxTokens: 9_000,
    maxCost: { amount: 1.5, currency: 'USD' },
  });
  assert.equal(result.config.foreground, false);
});

test('提交：钩子按各自字段写回，空费用不算上限', () => {
  const draft = runtimeConfigDraft({ ...CONFIG, budget: { maxSteps: 3 } });
  const result = validateRuntimeConfigDraft({
    ...draft,
    maxDurationMinutes: '0.5',
    maxCostUsd: '',
    modelTimeoutSeconds: '30',
    settleSeconds: '1.5',
  });
  assert.deepEqual(result.errors, {});
  assert.ok(result.config !== null);
  assert.deepEqual(result.config.budget, {
    maxSteps: 3,
    maxDurationMs: 30_000,
    maxTokens: DEFAULT_RUNTIME_BUDGET.maxTokens,
  });
  assert.equal(result.config.modelTimeoutMs, 30_000);
  assert.equal(result.config.settleMs, 1_500);
});

test('校验：必填、断言 JSON、正整数与等待时间逐字段报错', () => {
  const draft = runtimeConfigDraft(null);
  const result = validateRuntimeConfigDraft({
    ...draft,
    executable: '  ',
    gameProfilePath: '',
    goalAssertions: '[',
    maxSteps: '0',
    maxDurationMinutes: '0',
    maxTokens: '',
    maxCostUsd: '-1',
    modelProvider: 'custom',
    modelBaseUrl: 'ftp://example.com',
    modelTimeoutSeconds: '999.5',
    settleSeconds: '-1',
  });
  assert.equal(result.config, null);
  assert.equal(result.errors.executable, T.runtimeConfig.errors.executable);
  assert.equal(result.errors.gameProfilePath, T.runtimeConfig.errors.gameProfilePath);
  assert.equal(result.errors.goalAssertions, T.runtimeConfig.errors.goalAssertionsJson);
  assert.equal(result.errors.maxSteps, T.runtimeConfig.errors.positiveInteger);
  assert.equal(result.errors.maxDurationMinutes, T.runtimeConfig.errors.durationMinutes);
  assert.equal(result.errors.maxTokens, T.runtimeConfig.errors.positiveInteger);
  assert.equal(result.errors.maxCostUsd, T.runtimeConfig.errors.maxCost);
  assert.equal(result.errors.modelBaseUrl, T.runtimeConfig.errors.modelUrl);
  assert.equal(result.errors.modelTimeoutSeconds, T.runtimeConfig.errors.modelTimeoutSeconds);
  assert.equal(result.errors.settleSeconds, T.runtimeConfig.errors.settleSeconds);
});

test('校验：自定义提供方必须给出 http(s) 地址', () => {
  const result = validateRuntimeConfigDraft({
    ...runtimeConfigDraft(CONFIG),
    modelProvider: 'custom',
    modelBaseUrl: ' ',
  });
  assert.equal(result.config, null);
  assert.equal(result.errors.modelBaseUrl, T.runtimeConfig.errors.customBaseUrl);
});
