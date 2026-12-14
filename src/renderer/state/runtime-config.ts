import { T } from '../i18n/zh-CN.js';

/**
 * 运行配置表单的纯状态逻辑：配置文档 ⇄ 草稿字符串，以及保存前的逐字段校验。
 *
 * 表单把数字与数组都当文本编辑（逐行、JSON 文本域），提交时统一转换；这里不访问
 * IPC 也不读文件，服务端 `parseGuiRuntimeConfig` 仍是唯一权威校验。时长在界面上
 * 用秒/分钟，写入配置时换算回毫秒，存储口径不变。
 */

export const HOST_INTEGRITY_LEVELS = ['untrusted', 'low', 'medium', 'high', 'system'] as const;
export type HostIntegrityLevel = (typeof HOST_INTEGRITY_LEVELS)[number];

export const RECOGNIZER_CHOICES = ['maa', 'none'] as const;
export type RecognizerChoice = (typeof RECOGNIZER_CHOICES)[number];

export const MODEL_PROVIDERS = ['deepseek', 'custom'] as const;
export type ModelProvider = (typeof MODEL_PROVIDERS)[number];

export type CredentialMode = 'keep' | 'env';

export type RuntimeConfigDraft = {
  executable: string;
  executableArgs: string;
  gameProfilePath: string;
  allowRoots: string;
  hostIntegrity: HostIntegrityLevel;
  recognizer: RecognizerChoice;
  taskGoalType: string;
  goalAssertions: string;
  modelProvider: ModelProvider;
  modelBaseUrl: string;
  modelEndpointId: string;
  modelId: string;
  apiKeyFile: string;
  credentialMode: CredentialMode;
  modelTimeoutSeconds: string;
  maxSteps: string;
  maxDurationMinutes: string;
  maxTokens: string;
  maxCostUsd: string;
  settleSeconds: string;
  foreground: boolean;
};

export type RuntimeConfigErrors = Partial<Record<keyof RuntimeConfigDraft, string>>;

export const DEFAULT_RUNTIME_BUDGET = {
  maxSteps: 12,
  maxDurationMs: 600_000,
  maxTokens: 200_000,
} as const;

export const DEEPSEEK_BASE_URL = 'https://api.deepseek.com';

/** 未填地址或指向默认端点时按 DeepSeek 处理，其余地址都是自定义 OpenAI 兼容服务。 */
export function providerForBaseUrl(baseUrl: string): ModelProvider {
  const trimmed = baseUrl.trim();
  return trimmed.length === 0 || trimmed.replace(/\/+$/, '') === DEEPSEEK_BASE_URL
    ? 'deepseek'
    : 'custom';
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function recordOf(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function lineTextOf(value: unknown): string {
  if (!Array.isArray(value)) return '';
  return value.filter((entry): entry is string => typeof entry === 'string').join('\n');
}

function numberTextOf(value: unknown, fallback: number): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : String(fallback);
}

/** 毫秒 → 分钟文本；600000 → "10"，90000 → "1.5"。 */
function minutesTextOf(value: unknown, fallbackMs: number): string {
  const ms = typeof value === 'number' && Number.isFinite(value) ? value : fallbackMs;
  return String(Number((ms / 60_000).toFixed(3)));
}

/** 毫秒 → 秒文本；缺省时返回空串，交给占位提示说明默认值。 */
function secondsTextOf(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '';
  return String(Number((value / 1_000).toFixed(3)));
}

/** 配置文档（或缺失）→ 可编辑草稿；缺失时只给预算/识别默认值，不伪造路径。 */
export function runtimeConfigDraft(config: Record<string, unknown> | null): RuntimeConfigDraft {
  const source = config ?? {};
  const budget = recordOf(source.budget);
  const model = recordOf(source.model);
  const integrity =
    HOST_INTEGRITY_LEVELS.find((level) => level === source.hostIntegrity) ?? 'medium';
  const recognizer: RecognizerChoice = source.recognizer === 'none' ? 'none' : 'maa';
  const baseUrl = textOf(model.baseUrl);
  const apiKeyFile = textOf(model.apiKeyFile);
  return {
    executable: textOf(source.executable),
    executableArgs: lineTextOf(source.executableArgs),
    gameProfilePath: textOf(source.gameProfilePath),
    allowRoots: lineTextOf(source.allowRoots),
    hostIntegrity: integrity,
    recognizer,
    taskGoalType: textOf(source.taskGoalType) || 'custom',
    goalAssertions: Array.isArray(source.goalAssertions)
      ? JSON.stringify(source.goalAssertions, null, 2)
      : '',
    modelProvider: providerForBaseUrl(baseUrl),
    modelBaseUrl: baseUrl,
    modelEndpointId: textOf(model.endpointId),
    modelId: textOf(model.modelId),
    apiKeyFile,
    credentialMode: apiKeyFile.length > 0 ? 'keep' : 'env',
    modelTimeoutSeconds: secondsTextOf(source.modelTimeoutMs),
    maxSteps: numberTextOf(budget.maxSteps, DEFAULT_RUNTIME_BUDGET.maxSteps),
    maxDurationMinutes: minutesTextOf(budget.maxDurationMs, DEFAULT_RUNTIME_BUDGET.maxDurationMs),
    maxTokens: numberTextOf(budget.maxTokens, DEFAULT_RUNTIME_BUDGET.maxTokens),
    maxCostUsd:
      typeof recordOf(budget.maxCost).amount === 'number'
        ? String(recordOf(budget.maxCost).amount)
        : '',
    settleSeconds: secondsTextOf(source.settleMs),
    foreground: source.foreground === true,
  };
}

function linesOf(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function positiveIntegerText(text: string): number | undefined {
  if (!/^[1-9]\d*$/.test(text.trim())) return undefined;
  const value = Number(text.trim());
  return Number.isSafeInteger(value) ? value : undefined;
}

/** 非负十进制数；返回数值，格式不对返回 undefined。 */
function decimalText(text: string): number | undefined {
  const trimmed = text.trim();
  if (!/^(0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : undefined;
}

/**
 * 提交前校验并生成服务端配置。任何字段错误都阻止发送；返回 `config: null` 时调用方
 * 只展示 `errors`，不触碰服务端。
 */
export function validateRuntimeConfigDraft(draft: RuntimeConfigDraft): {
  errors: RuntimeConfigErrors;
  config: Record<string, unknown> | null;
} {
  const errors: RuntimeConfigErrors = {};

  const executable = draft.executable.trim();
  if (executable.length === 0) errors.executable = T.runtimeConfig.errors.executable;
  const gameProfilePath = draft.gameProfilePath.trim();
  if (gameProfilePath.length === 0) {
    errors.gameProfilePath = T.runtimeConfig.errors.gameProfilePath;
  }

  let goalAssertions: unknown[] | undefined;
  const assertionsText = draft.goalAssertions.trim();
  if (assertionsText.length === 0) {
    errors.goalAssertions = T.runtimeConfig.errors.goalAssertionsEmpty;
  } else {
    try {
      const parsed: unknown = JSON.parse(assertionsText);
      if (Array.isArray(parsed) && parsed.length > 0) goalAssertions = parsed;
      else errors.goalAssertions = T.runtimeConfig.errors.goalAssertionsEmpty;
    } catch {
      errors.goalAssertions = T.runtimeConfig.errors.goalAssertionsJson;
    }
  }

  const maxSteps = positiveIntegerText(draft.maxSteps);
  if (maxSteps === undefined) errors.maxSteps = T.runtimeConfig.errors.positiveInteger;
  const maxTokens = positiveIntegerText(draft.maxTokens);
  if (maxTokens === undefined) errors.maxTokens = T.runtimeConfig.errors.positiveInteger;

  const durationMinutes = decimalText(draft.maxDurationMinutes);
  const maxDurationMs =
    durationMinutes === undefined ? undefined : Math.round(durationMinutes * 60_000);
  if (
    durationMinutes === undefined ||
    durationMinutes <= 0 ||
    maxDurationMs === undefined ||
    !Number.isSafeInteger(maxDurationMs) ||
    maxDurationMs <= 0
  ) {
    errors.maxDurationMinutes = T.runtimeConfig.errors.durationMinutes;
  }

  let maxCost: { amount: number; currency: 'USD' } | undefined;
  const costText = draft.maxCostUsd.trim();
  if (costText.length > 0) {
    const amount = decimalText(costText);
    if (amount === undefined || amount < 0) {
      errors.maxCostUsd = T.runtimeConfig.errors.maxCost;
    } else {
      maxCost = { amount, currency: 'USD' };
    }
  }

  let modelTimeoutMs: number | undefined;
  const timeoutText = draft.modelTimeoutSeconds.trim();
  if (timeoutText.length > 0) {
    const seconds = positiveIntegerText(timeoutText);
    if (seconds === undefined)
      errors.modelTimeoutSeconds = T.runtimeConfig.errors.modelTimeoutSeconds;
    else modelTimeoutMs = seconds * 1_000;
  }

  let settleMs: number | undefined;
  const settleText = draft.settleSeconds.trim();
  if (settleText.length > 0) {
    const seconds = decimalText(settleText);
    if (seconds === undefined || seconds < 0) {
      errors.settleSeconds = T.runtimeConfig.errors.settleSeconds;
    } else {
      settleMs = Math.round(seconds * 1_000);
    }
  }

  const modelBaseUrl = draft.modelBaseUrl.trim();
  if (modelBaseUrl.length > 0 && !/^https?:\/\//i.test(modelBaseUrl)) {
    errors.modelBaseUrl = T.runtimeConfig.errors.modelUrl;
  } else if (draft.modelProvider === 'custom' && modelBaseUrl.length === 0) {
    errors.modelBaseUrl = T.runtimeConfig.errors.customBaseUrl;
  }
  const modelEndpointId = draft.modelEndpointId.trim();
  const modelId = draft.modelId.trim();
  const apiKeyFile = draft.apiKeyFile.trim();

  if (
    Object.keys(errors).length > 0 ||
    goalAssertions === undefined ||
    maxSteps === undefined ||
    maxTokens === undefined ||
    maxDurationMs === undefined
  ) {
    return { errors, config: null };
  }

  const budget: Record<string, unknown> = { maxSteps, maxDurationMs, maxTokens };
  if (maxCost !== undefined) budget.maxCost = maxCost;

  const config: Record<string, unknown> = {
    executable,
    executableArgs: linesOf(draft.executableArgs),
    gameProfilePath,
    hostIntegrity: draft.hostIntegrity,
    recognizer: draft.recognizer,
    taskGoalType: draft.taskGoalType.trim() || 'custom',
    goalAssertions,
    budget,
    foreground: draft.foreground,
  };
  const allowRoots = linesOf(draft.allowRoots);
  if (allowRoots.length > 0) config.allowRoots = allowRoots;
  if (settleMs !== undefined) config.settleMs = settleMs;
  if (modelTimeoutMs !== undefined) config.modelTimeoutMs = modelTimeoutMs;

  const model: Record<string, unknown> = {};
  if (modelBaseUrl.length > 0) model.baseUrl = modelBaseUrl;
  if (modelEndpointId.length > 0) model.endpointId = modelEndpointId;
  if (modelId.length > 0) model.modelId = modelId;
  if (draft.credentialMode === 'keep' && apiKeyFile.length > 0) model.apiKeyFile = apiKeyFile;
  if (Object.keys(model).length > 0) config.model = model;

  return { errors, config };
}
