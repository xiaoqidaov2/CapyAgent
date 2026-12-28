import type { AnyModel, ApiKeyAuth, MutableModels, Provider } from '@earendil-works/pi-ai';

export { PI_AI_VERSION } from '@earendil-works/pi-ai';

import { createModels, createProvider } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { CapyAgentError, ERROR, type ErrorCode } from '../contracts/errors.js';
import type { ModelConfig, ModelConfigSnapshot } from './config.js';
import { loadModelConfig, loadModelConfigFromSnapshot } from './config.js';
import {
  configuredFact,
  DEFAULT_REQUIRED_CAPABILITIES,
  type Discovery,
  discoverWithApiKey,
  factsOfChoice,
  type ModelChoice,
  type ModelChoiceView,
  type ModelProbe,
  type ModelRecommendation,
  type ModelRuntimeChoice,
  probeWithApiKey,
  type RequiredModelCapabilities,
  recommendModel,
  toModelChoice,
  unknownFact,
  viewOfChoice,
} from './discovery.js';
import { fetchModelEndpoint } from './endpoint-fetch.js';
import { type EffectiveModelLimits, resolveEffectiveModelLimits } from './tokens.js';

export type {
  Discovery,
  DiscoveryAction,
  DiscoveryErrorCode,
  DiscoveryStatus,
  Fact,
  FactSource,
  ModelCacheFact,
  ModelChoice,
  ModelChoiceFacts,
  ModelChoiceStatus,
  ModelChoiceView,
  ModelPricingFact,
  ModelProbe,
  ModelRuntimeChoice,
  ModelVerification,
  RequiredModelCapabilities,
} from './discovery.js';

/**
 * 模型运行时（TRD §5.7）：端点注册、真实模型发现、统一选择。
 *
 * 发现与推荐完全走 `discovery.ts` 的同一适配器：没有内置厂商目录回退，
 * 也没有“刷新失败就假装空列表/成功”的旧路径。`pinned` 模型不会静默替换。
 */

export type ModelListOptions = {
  /** `refresh === false` may reuse only this runtime's last successful fetch. */
  readonly refresh?: boolean;
  readonly signal?: AbortSignal;
  /** Drop entries reflecting the active authorization credential in their identity. */
  readonly excludeCredentialEcho?: boolean;
  /** Run a minimal verification request (cost is estimated in the result). */
  readonly probe?: boolean;
  readonly probeModelId?: string;
  readonly requiredCapabilities?: RequiredModelCapabilities;
};

export type ModelVerifyOptions = {
  readonly signal: AbortSignal;
  readonly requiredCapabilities?: RequiredModelCapabilities;
  readonly timeoutMs?: number;
};

export type ModelRuntime = {
  /** 当前端点下所有可用模型。默认触发真实网络拉取；失败会抛出。 */
  list(options?: ModelListOptions): Promise<ModelRuntimeChoice[]>;
  /** 选中的模型；`auto` 按能力/上下文/费用/稳定 ID 选，`pinned` 精确匹配。 */
  select(
    modelId: string,
    available: readonly ModelChoice[],
    options?: { readonly requiredCapabilities?: RequiredModelCapabilities },
  ): ModelChoice;
  /** T09 effective limits with conservative-guard notice for unknown facts. */
  limitsFor(choice: ModelChoice | ModelChoiceView): EffectiveModelLimits;
  /** 最小无副作用探测，区分“目录可读”与“模型可用”。 */
  verify(choice: ModelChoice | ModelChoiceView, options: ModelVerifyOptions): Promise<ModelProbe>;
  /** 拿到 pi-ai 的模型对象，供 `complete()` 用。 */
  modelFor(choice: ModelChoice): AnyModel;
  readonly models: MutableModels;
  readonly config: ModelConfig;
  readonly lastDiscovery?: Discovery | undefined;
};

function errorForDiscovery(discovery: Discovery): CapyAgentError {
  const code = discovery.errorCode;
  let errorCode: ErrorCode = ERROR.MODEL_REQUEST_FAILED;
  if (
    code === 'credential_missing' ||
    code === 'credential_expired' ||
    code === 'credential_scope_mismatch' ||
    code === 'credential_stale' ||
    code === 'credential_rejected' ||
    code === 'access_denied'
  ) {
    errorCode = ERROR.MODEL_AUTH_FAILED;
  } else if (code === 'timeout') {
    errorCode = ERROR.MODEL_TIMEOUT;
  } else if (
    code === 'no_compatible_model' ||
    code === 'model_not_found' ||
    code === 'model_not_usable' ||
    code === 'probe_rejected' ||
    code === 'models_not_supported'
  ) {
    errorCode = ERROR.MODEL_CAPABILITY_UNSUPPORTED;
  }
  return new CapyAgentError(
    errorCode,
    discovery.message ?? `model discovery failed: ${code ?? 'unknown'}`,
    { detail: code ?? 'model_discovery_failed' },
  );
}

function keyResolver(config: ModelConfig): () => Promise<string> {
  return async () => {
    if (config.resolveApiKey !== undefined) {
      try {
        const key = (await config.resolveApiKey()).trim();
        if (key.length > 0) return key;
        throw new CapyAgentError(
          ERROR.MODEL_AUTH_FAILED,
          'no model API key: 当前端点没有配置凭据',
          { detail: 'credential_missing' },
        );
      } catch (error) {
        if (error instanceof CapyAgentError) throw error;
        throw new CapyAgentError(
          ERROR.MODEL_AUTH_FAILED,
          'no model API key: 无法读取当前端点凭据',
          {
            detail: 'credential_missing',
            cause: error,
          },
        );
      }
    }
    const key = config.apiKey.trim();
    if (key.length === 0) {
      throw new CapyAgentError(ERROR.MODEL_AUTH_FAILED, 'no model API key: 当前端点没有配置凭据', {
        detail: 'credential_missing',
      });
    }
    return key;
  };
}

function apiKeyAuth(resolveKey: () => Promise<string>, credentialRef: string): ApiKeyAuth {
  return {
    name: 'Model API key',
    async resolve() {
      const apiKey = await resolveKey();
      if (apiKey.length === 0) return undefined;
      return { auth: { apiKey }, source: credentialRef };
    },
  };
}

function choiceViewOf(choice: ModelChoice | ModelChoiceView): ModelChoiceView {
  const maybeView = choice as ModelChoiceView;
  if (
    typeof maybeView.contextWindow === 'object' &&
    maybeView.contextWindow !== null &&
    'source' in maybeView.contextWindow
  ) {
    return maybeView;
  }
  return viewOfChoice(choice as ModelChoice);
}

function effectiveLimitsOf(
  choice: ModelChoice | ModelChoiceView,
  config: ModelConfig,
): EffectiveModelLimits {
  const view = choiceViewOf(choice);
  const contextValue = view.contextWindow.value ?? config.contextWindowTokens ?? null;
  const outputValue = view.maxOutputTokens.value ?? config.maxOutputTokens ?? null;
  return resolveEffectiveModelLimits({
    contextWindowTokens: contextValue,
    maxOutputTokens: outputValue,
    contextWindowSource:
      view.contextWindow.value !== null
        ? view.contextWindow.source
        : config.contextWindowTokens !== undefined
          ? 'configured'
          : view.contextWindow.source === 'unknown'
            ? 'unknown'
            : view.contextWindow.source,
    maxOutputSource:
      view.maxOutputTokens.value !== null
        ? view.maxOutputTokens.source
        : config.maxOutputTokens !== undefined
          ? 'configured'
          : view.maxOutputTokens.source === 'unknown'
            ? 'unknown'
            : view.maxOutputTokens.source,
  });
}

function modelForChoice(choice: ModelChoice, config: ModelConfig): AnyModel {
  const facts = factsOfChoice(choice);
  const view = choiceViewOf(choice);
  const limits = effectiveLimitsOf(choice, config);
  const context = limits.contextWindowTokens;
  const maxTokens = limits.maxOutputTokens;
  const image = facts.imageInput.value ?? config.imageInput ?? choice.imageInput;
  const pricing = facts.pricing.value;
  const cache = facts.cache.value;
  const compat =
    cache?.mode === 'cache_control'
      ? { cacheControlFormat: 'anthropic' as const }
      : cache?.mode === 'prompt_cache_key'
        ? { promptCacheKeyMode: 'enabled' as const }
        : undefined;
  const model = {
    id: choice.id,
    name: choice.name,
    api: 'openai-completions' as const,
    provider: config.endpointId,
    baseUrl: config.baseUrl,
    input: image ? (['text', 'image'] as const) : (['text'] as const),
    cost: {
      input: pricing?.inputPerMTok ?? 0,
      output: pricing?.outputPerMTok ?? 0,
      cacheRead: pricing?.cacheReadPerMTok ?? 0,
      cacheWrite: pricing?.cacheWritePerMTok ?? 0,
    },
    reasoning: view.verification?.reasoning.value ?? false,
    contextWindow: Math.max(1, Math.floor(context)),
    maxTokens: Math.max(1, Math.floor(maxTokens)),
    ...(compat === undefined ? {} : { compat }),
  };
  return model as unknown as AnyModel;
}

function buildProvider(
  config: ModelConfig,
  resolveKey: () => Promise<string>,
  runtimeModel: (choice: ModelChoice) => AnyModel,
): Provider {
  const api = openAICompletionsApi();
  return createProvider({
    id: config.endpointId,
    name: `endpoint ${config.endpointId}`,
    baseUrl: config.baseUrl,
    auth: { apiKey: apiKeyAuth(resolveKey, config.credentialRef) },
    // Static catalog is intentionally empty: every model comes from the real
    // endpoint discovery below, never from a bundled vendor catalog.
    models: [],
    api: {
      stream(model, context, options) {
        return api.stream(
          model,
          context,
          options?.fetch === undefined ? { ...options, fetch: fetchModelEndpoint } : options,
        );
      },
      streamSimple(model, context, options) {
        return api.streamSimple(
          model,
          context,
          options?.fetch === undefined ? { ...options, fetch: fetchModelEndpoint } : options,
        );
      },
    },
    fetchModels: async (context) => {
      const key = await resolveKey();
      const discovery = await discoverWithApiKey(
        {
          baseUrl: config.baseUrl,
          endpointId: config.endpointId,
          apiKey: key,
          revision: config.revision ?? 0,
          ...(config.requestTimeoutMs === undefined ? {} : { timeoutMs: config.requestTimeoutMs }),
          ...(config.maxResponseBytes === undefined
            ? {}
            : { maxResponseBytes: config.maxResponseBytes }),
          ...(config.requiredCapabilities === undefined
            ? {}
            : { requiredCapabilities: config.requiredCapabilities }),
        },
        context.signal ?? new AbortController().signal,
      );
      if (discovery.status === 'failed') {
        // Do not swallow refresh errors or turn them into an empty catalog.
        throw errorForDiscovery(discovery);
      }
      if (discovery.status === 'empty') return [];
      return discovery.models.map((entry) =>
        runtimeModel(toModelChoice(entry, fallbackOf(config))),
      );
    },
  });
}

function manualPinnedChoice(config: ModelConfig): ModelRuntimeChoice | undefined {
  if (config.selection !== 'pinned' || config.modelId === 'auto') return undefined;
  const id = config.modelId.trim();
  if (id.length === 0) return undefined;
  const view: ModelChoiceView = {
    id,
    name: id,
    contextWindow: configuredFact(config.contextWindowTokens ?? null),
    maxOutputTokens: configuredFact(config.maxOutputTokens ?? null),
    imageInput: configuredFact(config.imageInput ?? null),
    tools: unknownFact<boolean>(),
    pricing: unknownFact(),
    cache: unknownFact(),
    status: 'candidate',
  };
  return toModelChoice(view, fallbackOf(config));
}

function fallbackOf(config: ModelConfig): {
  readonly contextWindowTokens?: number;
  readonly maxOutputTokens?: number;
  readonly imageInput?: boolean;
} {
  return {
    ...(config.contextWindowTokens === undefined
      ? {}
      : { contextWindowTokens: config.contextWindowTokens }),
    ...(config.maxOutputTokens === undefined ? {} : { maxOutputTokens: config.maxOutputTokens }),
    ...(config.imageInput === undefined ? {} : { imageInput: config.imageInput }),
  };
}

/**
 * 冒烟专用：强制加载 OpenAI 兼容 API 模块。
 */
export async function loadOpenAICompletions(): Promise<void> {
  await import('@earendil-works/pi-ai/api/openai-completions');
}

/**
 * Discover models from an OpenAI-compatible endpoint (`GET {base}/models`).
 * Thin wrapper so GUI wizard/settings can list choices without selecting one.
 */
export async function discoverModelChoices(
  overrides: Partial<ModelConfig>,
): Promise<ModelChoice[]> {
  const runtime = createModelRuntime(overrides);
  return runtime.list({ refresh: true });
}

function runtimeFromConfig(config: ModelConfig): ModelRuntime {
  const resolveKey = keyResolver(config);
  const models = createModels();
  let lastDiscovery: Discovery | undefined;

  const runtime: ModelRuntime = {
    async list(options = {}) {
      if (
        options.refresh === false &&
        lastDiscovery !== undefined &&
        options.excludeCredentialEcho !== true
      ) {
        if (lastDiscovery.status === 'failed') throw errorForDiscovery(lastDiscovery);
        if (lastDiscovery.status === 'empty') return [];
        return lastDiscovery.models.map((entry) => toModelChoice(entry, fallbackOf(config)));
      }
      const signal = options.signal ?? new AbortController().signal;
      const key = await resolveKey();
      const discovery = await discoverWithApiKey(
        {
          baseUrl: config.baseUrl,
          endpointId: config.endpointId,
          apiKey: key,
          revision: config.revision ?? 0,
          ...(config.requestTimeoutMs === undefined ? {} : { timeoutMs: config.requestTimeoutMs }),
          ...(config.maxResponseBytes === undefined
            ? {}
            : { maxResponseBytes: config.maxResponseBytes }),
          ...(options.requiredCapabilities === undefined &&
          config.requiredCapabilities === undefined
            ? { requiredCapabilities: DEFAULT_REQUIRED_CAPABILITIES }
            : {
                requiredCapabilities:
                  options.requiredCapabilities ??
                  config.requiredCapabilities ??
                  DEFAULT_REQUIRED_CAPABILITIES,
              }),
          ...(options.excludeCredentialEcho === true ? { excludeCredentialEcho: true } : {}),
          ...(options.probe === undefined ? {} : { probe: options.probe }),
          ...(options.probeModelId === undefined ? {} : { probeModelId: options.probeModelId }),
          ...(config.discoveryRecordPath === undefined
            ? {}
            : { recordPath: config.discoveryRecordPath }),
        },
        signal,
      );
      lastDiscovery = discovery;
      if (discovery.status === 'failed') {
        if (discovery.errorCode === 'models_not_supported') {
          const manual = manualPinnedChoice(config);
          if (manual !== undefined) return [manual];
        }
        throw errorForDiscovery(discovery);
      }
      if (discovery.status === 'empty') return [];
      return discovery.models.map((entry) => toModelChoice(entry, fallbackOf(config)));
    },

    limitsFor(choice) {
      return effectiveLimitsOf(choice, config);
    },

    select(modelId, available, options = {}) {
      const required =
        options.requiredCapabilities ??
        config.requiredCapabilities ??
        DEFAULT_REQUIRED_CAPABILITIES;
      const exactId =
        modelId !== 'auto'
          ? modelId
          : config.selection === 'pinned' && config.modelId !== 'auto'
            ? config.modelId
            : undefined;
      if (exactId !== undefined) {
        const exact = available.find((choice) => choice.id === exactId);
        if (exact === undefined) {
          throw new CapyAgentError(
            ERROR.MODEL_CAPABILITY_UNSUPPORTED,
            `model ${exactId} is not offered by the endpoint; available: ${
              available.map((choice) => choice.id).join(', ') || '(none)'
            }; reselect a model`,
            { detail: 'model_not_available' },
          );
        }
        return exact;
      }
      if (available.length === 0) {
        throw new CapyAgentError(
          ERROR.MODEL_CAPABILITY_UNSUPPORTED,
          'endpoint returned no models; check baseUrl and api key',
          { detail: 'no_models' },
        );
      }
      const recommendation: ModelRecommendation = recommendModel(
        available.map((choice) => viewOfChoice(choice)),
        required,
      );
      const chosenId = recommendation.recommendedId;
      if (chosenId === undefined) {
        throw new CapyAgentError(
          ERROR.MODEL_CAPABILITY_UNSUPPORTED,
          'no model satisfies required capabilities; check endpoint or enter an exact model ID',
          { detail: 'no_compatible_model' },
        );
      }
      const chosen = available.find((choice) => choice.id === chosenId);
      if (chosen === undefined) {
        throw new CapyAgentError(
          ERROR.MODEL_CAPABILITY_UNSUPPORTED,
          `recommended model ${chosenId} disappeared from the endpoint list; refresh and retry`,
          { detail: 'model_not_available' },
        );
      }
      return chosen;
    },

    async verify(choice, options) {
      const view = choiceViewOf(choice);
      const key = await resolveKey();
      return probeWithApiKey(
        {
          baseUrl: config.baseUrl,
          endpointId: config.endpointId,
          apiKey: key,
          revision: config.revision ?? 0,
          modelId: view.id,
          ...(config.requestTimeoutMs === undefined && options.timeoutMs === undefined
            ? {}
            : { timeoutMs: options.timeoutMs ?? config.requestTimeoutMs }),
          ...(config.maxResponseBytes === undefined
            ? {}
            : { maxResponseBytes: config.maxResponseBytes }),
          requiredCapabilities:
            options.requiredCapabilities ??
            config.requiredCapabilities ??
            DEFAULT_REQUIRED_CAPABILITIES,
          pricing: view.pricing.value,
        },
        options.signal,
      );
    },

    modelFor(choice) {
      return modelForChoice(choice, config);
    },

    models,
    config,
    get lastDiscovery() {
      return lastDiscovery;
    },
  };

  const provider = buildProvider(config, resolveKey, (choice) => modelForChoice(choice, config));
  models.setProvider(provider);
  return runtime;
}

export function createModelRuntime(overrides: Partial<ModelConfig> = {}): ModelRuntime {
  return runtimeFromConfig(loadModelConfig(overrides));
}

/**
 * T03 快照适配器：走同一个运行时与发现适配器，动态凭据每次重新校验撤销。
 */
export async function createModelRuntimeFromSnapshot(
  snapshot: ModelConfigSnapshot,
): Promise<ModelRuntime> {
  const config = await loadModelConfigFromSnapshot(snapshot);
  return runtimeFromConfig(config);
}
