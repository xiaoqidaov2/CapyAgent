import {
  EndpointUrlError,
  isLoopbackHostname,
  normalizeEndpointUrl,
} from '../../contracts/endpoint.js';
import type { FactSource, ModelChoiceView, ModelFact } from '../../contracts/ipc.js';
import { T } from '../i18n/zh-CN.js';

/**
 * 运行配置表单的纯状态逻辑：配置文档 ⇄ 草稿字符串，以及保存前的逐字段校验。
 *
 * 表单把数字与数组都当文本编辑（逐行、JSON 文本域），提交时统一转换；这里不访问
 * IPC 也不读文件，服务端 `parseGuiRuntimeConfig` 仍是唯一权威校验。界面上的秒
 * 写入配置时换算回毫秒。
 */

export const HOST_INTEGRITY_LEVELS = ['untrusted', 'low', 'medium', 'high', 'system'] as const;
export type HostIntegrityLevel = (typeof HOST_INTEGRITY_LEVELS)[number];

export const RECOGNIZER_CHOICES = ['maa', 'none'] as const;
export type RecognizerChoice = (typeof RECOGNIZER_CHOICES)[number];

export type ConfiguredModelFactsInput = {
  readonly id: string;
  readonly name?: string;
  readonly contextWindowTokens?: number | undefined;
  readonly maxOutputTokens?: number | undefined;
  readonly imageInput?: boolean | undefined;
};

/** Configured limits only; missing values stay explicitly unknown, never vendor defaults. */
export function configuredModelFacts(input: ConfiguredModelFactsInput): ModelChoiceView {
  const configured = <T>(value: T | undefined): ModelFact<T> =>
    value === undefined ? { value: null, source: 'unknown' } : { value, source: 'configured' };
  return {
    id: input.id,
    name: input.name ?? input.id,
    contextWindow: configured(input.contextWindowTokens),
    maxOutputTokens: configured(input.maxOutputTokens),
    imageInput: configured(input.imageInput),
    tools: { value: null, source: 'unknown' },
    pricing: { value: null, source: 'unknown' },
    cache: { value: null, source: 'unknown' },
    status: 'candidate',
  };
}

export function discoveryReasonLabel(reason: string): string {
  if (reason.startsWith('recommended:')) {
    return T.discovery.reasons.recommended.replace('{id}', reason.slice('recommended:'.length));
  }
  if (reason.startsWith('excluded:')) {
    const [id, detail = ''] = reason.slice('excluded:'.length).split(':');
    return T.discovery.reasons.excluded.replace('{id}', id ?? '').replace('{detail}', detail);
  }
  switch (reason) {
    case 'verified_capabilities':
      return T.discovery.reasons.verifiedCapabilities;
    case 'context_window_satisfied':
      return T.discovery.reasons.contextWindowSatisfied;
    case 'candidate_unverified_capabilities':
      return T.discovery.reasons.candidateUnverified;
    case 'known_cost':
      return T.discovery.reasons.knownCost;
    case 'stable_id_sort':
      return T.discovery.reasons.stableIdSort;
    case 'no_compatible_model':
      return T.discovery.reasons.noCompatibleModel;
    default:
      return reason;
  }
}

export type CredentialMode = 'keep' | 'env';

export type RuntimeConfigDraft = {
  executable: string;
  executableArgs: string;
  gameProfilePath: string;
  allowRoots: string;
  hostIntegrity: HostIntegrityLevel;
  recognizer: RecognizerChoice;
  readonly legacyTaskGoalType?: string;
  /** 表单不编辑的模型限额：原样保留，保存时不能悄悄删掉手写配置。 */
  readonly preservedModelLimits?: {
    readonly contextWindowTokens?: number;
    readonly maxOutputTokens?: number;
  };
  goalAssertions: string;
  modelBaseUrl: string;
  modelId: string;
  apiKeyFile: string;
  credentialMode: CredentialMode;
  modelTimeoutSeconds: string;
  settleSeconds: string;
  foreground: boolean;
};

export type RuntimeConfigErrors = Partial<Record<keyof RuntimeConfigDraft, string>>;

export const DEEPSEEK_BASE_URL = 'https://api.deepseek.com';

type ModelBaseUrlCheck =
  | { readonly ok: true; readonly normalized: string }
  | { readonly ok: false; readonly message: string };

export function checkModelBaseUrl(raw: string): ModelBaseUrlCheck {
  try {
    const address = raw.trim();
    const host = /^(\[[^\]]+\]|[^/:]+)(?=[:/]|$)/.exec(address)?.[1];
    return {
      ok: true,
      normalized: normalizeEndpointUrl(
        host && isLoopbackHostname(host) ? `http://${address}` : address,
      ),
    };
  } catch (error) {
    if (!(error instanceof EndpointUrlError)) throw error;
    return {
      ok: false,
      message:
        error.code === 'https_required'
          ? T.runtimeConfig.errors.modelHttpsRequired
          : T.runtimeConfig.errors.modelUrl,
    };
  }
}

/** Display helpers that respect fact provenance rather than guessing. */
export function modelContextLabel(choice: ModelChoiceView): string {
  if (choice.contextWindow.value === null) {
    return `上下文未知（${factSourceLabel(choice.contextWindow.source)}）`;
  }
  return `上下文窗口 ${choice.contextWindow.value} tokens（${factSourceLabel(
    choice.contextWindow.source,
  )}）`;
}

export function modelOutputLabel(choice: ModelChoiceView): string {
  if (choice.maxOutputTokens.value === null) {
    return `最大输出未知（${factSourceLabel(choice.maxOutputTokens.source)}）`;
  }
  return `最大输出 ${choice.maxOutputTokens.value} tokens（${factSourceLabel(
    choice.maxOutputTokens.source,
  )}）`;
}

export function factSourceLabel(source: FactSource): string {
  switch (source) {
    case 'reported':
      return '端点报告';
    case 'measured':
      return '实测';
    case 'configured':
      return '用户配置';
    default:
      return '未知';
  }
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

/** 毫秒 → 秒文本；缺省时返回空串，交给占位提示说明默认值。 */
function secondsTextOf(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '';
  return String(Number((value / 1_000).toFixed(3)));
}

/** 配置文档（或缺失）→ 可编辑草稿；缺失时不伪造路径。 */
export function runtimeConfigDraft(config: Record<string, unknown> | null): RuntimeConfigDraft {
  const source = config ?? {};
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
    ...(typeof source.taskGoalType === 'string' ? { legacyTaskGoalType: source.taskGoalType } : {}),
    ...(typeof model.contextWindowTokens === 'number' || typeof model.maxOutputTokens === 'number'
      ? {
          preservedModelLimits: {
            ...(typeof model.contextWindowTokens === 'number'
              ? { contextWindowTokens: model.contextWindowTokens }
              : {}),
            ...(typeof model.maxOutputTokens === 'number'
              ? { maxOutputTokens: model.maxOutputTokens }
              : {}),
          },
        }
      : {}),
    goalAssertions: Array.isArray(source.goalAssertions)
      ? JSON.stringify(source.goalAssertions, null, 2)
      : '',
    modelBaseUrl: baseUrl,
    modelId: textOf(model.modelId),
    apiKeyFile,
    credentialMode: apiKeyFile.length > 0 ? 'keep' : 'env',
    modelTimeoutSeconds: secondsTextOf(source.modelTimeoutMs),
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
  const gameProfilePath = draft.gameProfilePath.trim();

  let goalAssertions: unknown[] | undefined;
  const assertionsText = draft.goalAssertions.trim();
  if (assertionsText.length > 0) {
    try {
      const parsed: unknown = JSON.parse(assertionsText);
      if (Array.isArray(parsed) && parsed.length > 0) goalAssertions = parsed;
      else errors.goalAssertions = T.runtimeConfig.errors.goalAssertionsEmpty;
    } catch {
      errors.goalAssertions = T.runtimeConfig.errors.goalAssertionsJson;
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

  let modelBaseUrl: string | undefined;
  if (draft.modelBaseUrl.trim().length > 0) {
    const check = checkModelBaseUrl(draft.modelBaseUrl);
    if (check.ok) modelBaseUrl = check.normalized;
    else errors.modelBaseUrl = check.message;
  }
  const modelId = draft.modelId.trim();
  const apiKeyFile = draft.apiKeyFile.trim();

  if (Object.keys(errors).length > 0) return { errors, config: null };

  const config: Record<string, unknown> = {
    ...(executable.length === 0 ? {} : { executable }),
    executableArgs: linesOf(draft.executableArgs),
    ...(gameProfilePath.length === 0 ? {} : { gameProfilePath }),
    hostIntegrity: draft.hostIntegrity,
    recognizer: draft.recognizer,
    ...(draft.legacyTaskGoalType ? { taskGoalType: draft.legacyTaskGoalType } : {}),
    ...(goalAssertions === undefined ? {} : { goalAssertions }),
    foreground: draft.foreground,
  };
  const allowRoots = linesOf(draft.allowRoots);
  if (allowRoots.length > 0) config.allowRoots = allowRoots;
  if (settleMs !== undefined) config.settleMs = settleMs;
  if (modelTimeoutMs !== undefined) config.modelTimeoutMs = modelTimeoutMs;

  const model: Record<string, unknown> = {};
  if (modelBaseUrl !== undefined) model.baseUrl = modelBaseUrl;
  if (modelId.length > 0) model.modelId = modelId;
  if (draft.credentialMode === 'keep' && apiKeyFile.length > 0) model.apiKeyFile = apiKeyFile;
  if (draft.preservedModelLimits?.contextWindowTokens !== undefined) {
    model.contextWindowTokens = draft.preservedModelLimits.contextWindowTokens;
  }
  if (draft.preservedModelLimits?.maxOutputTokens !== undefined) {
    model.maxOutputTokens = draft.preservedModelLimits.maxOutputTokens;
  }
  if (Object.keys(model).length > 0) config.model = model;

  return { errors, config };
}
