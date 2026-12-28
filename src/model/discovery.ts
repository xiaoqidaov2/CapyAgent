import { randomUUID } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { EndpointUrlError, normalizeEndpointUrl } from '../contracts/endpoint.js';
import { CapyAgentError, ERROR } from '../contracts/errors.js';
import { fetchModelEndpoint } from './endpoint-fetch.js';

/**
 * OpenAI-compatible endpoint discovery (T05).
 *
 * This module is the single adapter used by the GUI/CLI discovery entry points
 * and by `createModelRuntime().list/select`.  It deliberately has no fallback
 * model catalog: every model fact is reported by the endpoint, measured by a
 * real probe, configured by the user, or explicitly unknown.
 */

export type FactSource = 'reported' | 'measured' | 'configured' | 'unknown';

export type Fact<T> = {
  readonly value: T | null;
  readonly source: FactSource;
  readonly asOf?: string;
};

export type ModelPricingFact = {
  readonly inputPerMTok: number;
  readonly outputPerMTok: number;
  readonly cacheReadPerMTok: number | null;
  readonly cacheWritePerMTok: number | null;
  readonly currency: 'USD';
};

export type ModelCacheFact = {
  readonly mode: 'cache_control' | 'prompt_cache_key' | 'none' | 'unknown';
  readonly supported: boolean | null;
};

export type ModelChoiceFacts = {
  readonly contextWindow: Fact<number>;
  readonly maxOutputTokens: Fact<number>;
  readonly imageInput: Fact<boolean>;
  readonly tools: Fact<boolean>;
  readonly pricing: Fact<ModelPricingFact>;
  readonly cache: Fact<ModelCacheFact>;
};

export type ModelChoiceStatus = 'candidate' | 'verified';

export type ModelProbeUsage = {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly totalTokens: number | null;
  readonly costUsd: number | null;
};

export type ProbeCostEstimate = {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number | null;
};

export type ModelVerification = {
  readonly ok: boolean;
  readonly requestId: string;
  readonly requestedModelId: string;
  readonly reasoning: Fact<boolean>;
  readonly tools: Fact<boolean>;
  readonly imageInput: Fact<boolean>;
  readonly costEstimate: ProbeCostEstimate;
  readonly usage?: ModelProbeUsage;
  readonly errorCode?: DiscoveryErrorCode;
  readonly message?: string;
  readonly at: string;
};

export type ModelChoiceView = {
  readonly id: string;
  readonly name: string;
  readonly contextWindow: Fact<number>;
  readonly maxOutputTokens: Fact<number>;
  readonly imageInput: Fact<boolean>;
  readonly tools: Fact<boolean>;
  readonly pricing: Fact<ModelPricingFact>;
  readonly cache: Fact<ModelCacheFact>;
  readonly status: ModelChoiceStatus;
  readonly verification?: ModelVerification;
};

/**
 * Internal/legacy runtime choice.  The flat scalar fields remain for existing
 * callers (`PiModelPort`, CLI composition), while `facts` is the authoritative
 * capability record.  Unknown facts are never replaced by a vendor template:
 * the flat fields only carry a local conservative guard when unknown.
 */
export type ModelChoice = {
  readonly id: string;
  readonly name: string;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly imageInput: boolean;
  readonly inputPerMTok: number | null;
  readonly outputPerMTok: number | null;
  readonly cacheReadPerMTok: number | null;
  readonly cacheWritePerMTok: number | null;
  readonly tools?: boolean;
  readonly facts?: ModelChoiceFacts;
  readonly status?: ModelChoiceStatus;
  readonly verification?: ModelVerification;
};

export type ModelRuntimeChoice = ModelChoice & {
  readonly facts: ModelChoiceFacts;
  readonly status: ModelChoiceStatus;
};

export type DiscoveryStatus = 'ok' | 'empty' | 'failed';

export type DiscoveryAction = 'retry' | 'check_address' | 'change_key';

export type DiscoveryErrorCode =
  | 'credential_missing'
  | 'credential_expired'
  | 'credential_scope_mismatch'
  | 'credential_stale'
  | 'credential_rejected'
  | 'access_denied'
  | 'invalid_base_url'
  | 'https_required'
  | 'invalid_endpoint_id'
  | 'invalid_revision'
  | 'models_not_supported'
  | 'redirect_blocked'
  | 'response_too_large'
  | 'invalid_response'
  | 'timeout'
  | 'aborted'
  | 'network_error'
  | 'rate_limited'
  | 'server_error'
  | 'http_error'
  | 'empty_list'
  | 'no_compatible_model'
  | 'probe_rejected'
  | 'model_not_found'
  | 'model_not_usable';

export type ModelProbe = {
  readonly ok: boolean;
  readonly modelId: string;
  readonly requestId: string;
  readonly at: string;
  readonly reasoning: Fact<boolean>;
  readonly tools: Fact<boolean>;
  readonly imageInput: Fact<boolean>;
  readonly costEstimate: ProbeCostEstimate;
  readonly latencyMs: number;
  readonly errorCode?: DiscoveryErrorCode;
  readonly message?: string;
  readonly actions?: readonly DiscoveryAction[];
  readonly httpStatus?: number;
  readonly usage?: ModelProbeUsage;
};

export type Discovery = {
  readonly revision: number;
  readonly status: DiscoveryStatus;
  readonly models: readonly ModelChoiceView[];
  readonly recommendedId?: string;
  readonly errorCode?: DiscoveryErrorCode;
  readonly message?: string;
  readonly actions?: readonly DiscoveryAction[];
  readonly requestId: string;
  /** Redacted request path (`/custom/v1/models`), never the host, query or key. */
  readonly path: string;
  readonly reasons: readonly string[];
  readonly catalogReadable: boolean;
  readonly usable?: boolean;
  readonly probe?: ModelProbe;
  readonly requestedModelId?: string;
  readonly httpStatus?: number;
  readonly at: string;
};

export type DiscoveryActionList = readonly DiscoveryAction[];

export type RequiredModelCapabilities = {
  readonly imageInput?: boolean;
  readonly tools?: boolean;
  readonly reasoning?: boolean;
  readonly minContextWindow?: number;
};

export const DEFAULT_REQUIRED_CAPABILITIES: RequiredModelCapabilities = Object.freeze({
  imageInput: true,
  tools: true,
  minContextWindow: 8192,
});

export const DISCOVERY_REQUEST_TIMEOUT_MS = 10_000;
export const DISCOVERY_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
/** Local conservative guard only when the endpoint did not report a limit. */
export const CONSERVATIVE_CONTEXT_WINDOW = 8192;
export const CONSERVATIVE_MAX_OUTPUT = 1024;

export type DiscoveryClock = { now(): number };
export type FetchLike = typeof fetch;

export function unknownFact<T>(): Fact<T> {
  return { value: null, source: 'unknown' };
}

export function reportedFact<T>(value: T | null, asOf?: string): Fact<T> {
  if (value === null) return unknownFact<T>();
  return asOf === undefined ? { value, source: 'reported' } : { value, source: 'reported', asOf };
}

export function measuredFact<T>(value: T | null, asOf?: string): Fact<T> {
  if (value === null) return unknownFact<T>();
  return asOf === undefined ? { value, source: 'measured' } : { value, source: 'measured', asOf };
}

export function configuredFact<T>(value: T | null): Fact<T> {
  if (value === null) return unknownFact<T>();
  return { value, source: 'configured' };
}

/* --------------------------------------------------------------- URL checks */

export type BaseUrlCheck =
  | {
      readonly ok: true;
      readonly normalized: string;
      readonly modelsUrl: string;
      readonly chatUrl: string;
      readonly path: string;
    }
  | {
      readonly ok: false;
      readonly code: DiscoveryErrorCode;
      readonly message: string;
      readonly actions: DiscoveryActionList;
    };

function actionsOf(...actions: DiscoveryAction[]): DiscoveryAction[] {
  const seen = new Set<DiscoveryAction>();
  const out: DiscoveryAction[] = [];
  for (const action of actions) {
    if (seen.has(action)) continue;
    seen.add(action);
    out.push(action);
  }
  return out;
}

/** Resolve both operations relative to the same canonical provider base. */
export function checkDiscoveryBaseUrl(raw: string): BaseUrlCheck {
  try {
    const text = raw.trim();
    if (text.length > 2048) throw new EndpointUrlError('invalid_base_url');
    const normalized = normalizeEndpointUrl(text);
    const modelsUrl = `${normalized}/models`;
    return {
      ok: true,
      normalized,
      modelsUrl,
      chatUrl: `${normalized}/chat/completions`,
      path: new URL(modelsUrl).pathname,
    };
  } catch (error) {
    if (!(error instanceof EndpointUrlError)) throw error;
    return {
      ok: false,
      code: error.code,
      message: error.message,
      actions: actionsOf('check_address'),
    };
  }
}

/* ------------------------------------------------------------ HTTP helpers */

type FetchFailure = {
  readonly ok: false;
  readonly code: DiscoveryErrorCode;
  readonly message: string;
  readonly actions: DiscoveryActionList;
  readonly status?: number;
  readonly detailText?: string;
};

type FetchOutcome =
  | { readonly ok: true; readonly status: number; readonly text: string }
  | FetchFailure;

function statusFailure(status: number): FetchFailure {
  if (status === 401) {
    return {
      ok: false,
      code: 'credential_rejected',
      message: '端点拒绝凭据（HTTP 401）；请更换 Key',
      actions: actionsOf('change_key'),
      status,
    };
  }
  if (status === 403) {
    return {
      ok: false,
      code: 'access_denied',
      message: '端点拒绝访问（HTTP 403）；请检查 Key 权限或更换 Key',
      actions: actionsOf('change_key', 'check_address'),
      status,
    };
  }
  if (status === 404 || status === 405 || status === 501) {
    return {
      ok: false,
      code: 'models_not_supported',
      message: `端点不支持模型列表（HTTP ${status}）；请检查地址，或输入精确模型 ID 进行探测`,
      actions: actionsOf('check_address'),
      status,
    };
  }
  if (status === 429) {
    return {
      ok: false,
      code: 'rate_limited',
      message: '端点限流（HTTP 429）；请稍后重试',
      actions: actionsOf('retry'),
      status,
    };
  }
  if (status >= 500) {
    return {
      ok: false,
      code: 'server_error',
      message: `端点服务错误（HTTP ${status}）；请重试`,
      actions: actionsOf('retry'),
      status,
    };
  }
  return {
    ok: false,
    code: 'http_error',
    message: `端点请求失败（HTTP ${status}）；请检查地址或更换 Key`,
    actions: actionsOf('check_address', 'change_key'),
    status,
  };
}

function clampTimeout(timeoutMs: number | undefined): number {
  const requested = timeoutMs === undefined ? DISCOVERY_REQUEST_TIMEOUT_MS : timeoutMs;
  if (!Number.isFinite(requested)) return DISCOVERY_REQUEST_TIMEOUT_MS;
  return Math.max(1, Math.min(Math.floor(requested), DISCOVERY_REQUEST_TIMEOUT_MS));
}

function clampBytes(maxBytes: number | undefined): number {
  const requested = maxBytes === undefined ? DISCOVERY_MAX_RESPONSE_BYTES : maxBytes;
  if (!Number.isFinite(requested)) return DISCOVERY_MAX_RESPONSE_BYTES;
  return Math.max(1, Math.min(Math.floor(requested), DISCOVERY_MAX_RESPONSE_BYTES));
}

async function fetchText(options: {
  readonly url: string;
  readonly method: 'GET' | 'POST';
  readonly headers: Record<string, string>;
  readonly body?: string;
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  readonly maxBytes: number;
  readonly fetchImpl: FetchLike;
}): Promise<FetchOutcome> {
  const controller = new AbortController();
  const timeoutMs = clampTimeout(options.timeoutMs);
  const maxBytes = clampBytes(options.maxBytes);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onAbort = (): void => controller.abort();
  if (options.signal.aborted) controller.abort();
  else options.signal.addEventListener('abort', onAbort, { once: true });
  const cleanup = (): void => {
    clearTimeout(timer);
    options.signal.removeEventListener('abort', onAbort);
  };

  try {
    let response: Response;
    try {
      response = await options.fetchImpl(options.url, {
        method: options.method,
        headers: options.headers,
        ...(options.body === undefined ? {} : { body: options.body }),
        redirect: 'manual',
        signal: controller.signal,
      });
    } catch (error) {
      if (options.signal.aborted) {
        return {
          ok: false,
          code: 'aborted',
          message: '请求已取消',
          actions: actionsOf(),
        };
      }
      if (timedOut) {
        return {
          ok: false,
          code: 'timeout',
          message: `请求超过 ${timeoutMs}ms 未响应；请重试或检查地址`,
          actions: actionsOf('retry', 'check_address'),
        };
      }
      const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
      const detail = cause instanceof Error ? cause.message : String(cause);
      return {
        ok: false,
        code: 'network_error',
        message: `无法连接端点：${detail}；请检查地址或重试`,
        actions: actionsOf('retry', 'check_address'),
      };
    }

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        code: 'redirect_blocked',
        message: `端点返回重定向（HTTP ${response.status}）；为避免转发凭据已拒绝，请检查地址`,
        actions: actionsOf('check_address'),
        status: response.status,
      };
    }
    if (!response.ok) {
      const failure = statusFailure(response.status);
      if (response.status !== 400 && response.status !== 422) {
        await response.body?.cancel().catch(() => undefined);
        return failure;
      }
      if (response.body === null) return failure;
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      const cap = Math.min(maxBytes, 64 * 1024);
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value === undefined) continue;
        total += value.byteLength;
        if (total > cap) {
          await reader.cancel().catch(() => undefined);
          break;
        }
        chunks.push(value);
      }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      const detailText = new TextDecoder('utf-8').decode(merged);
      return detailText.length === 0 ? failure : { ...failure, detailText };
    }

    const declared = response.headers.get('content-length');
    if (declared !== null) {
      const length = Number(declared);
      if (Number.isFinite(length) && length > maxBytes) {
        await response.body?.cancel().catch(() => undefined);
        return {
          ok: false,
          code: 'response_too_large',
          message: `响应超过 ${maxBytes} 字节限制；请检查地址`,
          actions: actionsOf('check_address'),
          status: response.status,
        };
      }
    }
    if (response.body === null) return { ok: true, status: response.status, text: '' };

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value !== undefined) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return {
            ok: false,
            code: 'response_too_large',
            message: `响应超过 ${maxBytes} 字节限制；请检查地址`,
            actions: actionsOf('check_address'),
            status: response.status,
          };
        }
        chunks.push(value);
      }
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return {
      ok: true,
      status: response.status,
      text: new TextDecoder('utf-8').decode(merged),
    };
  } catch (error) {
    if (options.signal.aborted) {
      return { ok: false, code: 'aborted', message: '请求已取消', actions: actionsOf() };
    }
    if (timedOut) {
      return {
        ok: false,
        code: 'timeout',
        message: `请求超过 ${timeoutMs}ms 未响应；请重试或检查地址`,
        actions: actionsOf('retry', 'check_address'),
      };
    }
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      code: 'network_error',
      message: `读取端点响应失败：${detail}`,
      actions: actionsOf('retry', 'check_address'),
    };
  } finally {
    cleanup();
  }
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

/* ------------------------------------------------------- endpoint metadata */

type RawEntry = Record<string, unknown>;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function numberFactOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

function nonNegativeNumberOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function firstNumber(
  fields: readonly (Record<string, unknown> | undefined)[],
  keys: readonly string[],
): number | undefined {
  for (const field of fields) {
    if (field === undefined) continue;
    for (const key of keys) {
      const value = numberFactOf(field[key]);
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

function firstNonNegative(
  fields: readonly (Record<string, unknown> | undefined)[],
  keys: readonly string[],
): number | undefined {
  for (const field of fields) {
    if (field === undefined) continue;
    for (const key of keys) {
      const value = nonNegativeNumberOf(field[key]);
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

function firstBoolean(
  fields: readonly (Record<string, unknown> | undefined)[],
  keys: readonly string[],
): boolean | undefined {
  for (const field of fields) {
    if (field === undefined) continue;
    for (const key of keys) {
      const value = field[key];
      if (typeof value === 'boolean') return value;
    }
  }
  return undefined;
}

function modalitiesImage(
  fields: readonly (Record<string, unknown> | undefined)[],
): boolean | undefined {
  for (const field of fields) {
    if (field === undefined) continue;
    for (const key of [
      'input_modalities',
      'inputModalities',
      'modalities',
      'input',
      'supported_input_types',
      'supportedInputTypes',
    ]) {
      const value = field[key];
      if (!Array.isArray(value)) continue;
      if (value.some((entry) => typeof entry === 'string' && entry.toLowerCase() === 'image')) {
        return true;
      }
      if (value.length > 0) return false;
    }
  }
  return undefined;
}

function pricingFactOf(
  fields: readonly (Record<string, unknown> | undefined)[],
): ModelPricingFact | undefined {
  for (const field of fields) {
    if (field === undefined) continue;
    for (const key of ['pricing', 'price', 'cost']) {
      const pricing = asRecord(field[key]);
      if (pricing === undefined) continue;
      const input = firstNonNegative(
        [pricing],
        ['inputPerMTok', 'input_per_mtok', 'input_per_million', 'input', 'prompt', 'promptPerMTok'],
      );
      const output = firstNonNegative(
        [pricing],
        [
          'outputPerMTok',
          'output_per_mtok',
          'output_per_million',
          'output',
          'completion',
          'completionPerMTok',
        ],
      );
      if (input === undefined || output === undefined) continue;
      const cacheRead =
        firstNonNegative(
          [pricing],
          ['cacheReadPerMTok', 'cache_read_per_mtok', 'cacheRead', 'cache_read'],
        ) ?? null;
      const cacheWrite =
        firstNonNegative(
          [pricing],
          ['cacheWritePerMTok', 'cache_write_per_mtok', 'cacheWrite', 'cache_write'],
        ) ?? null;
      return {
        inputPerMTok: input,
        outputPerMTok: output,
        cacheReadPerMTok: cacheRead,
        cacheWritePerMTok: cacheWrite,
        currency: 'USD',
      };
    }
  }
  return undefined;
}

function cacheFactOf(
  fields: readonly (Record<string, unknown> | undefined)[],
): ModelCacheFact | undefined {
  const cacheControl = firstBoolean(fields, ['cache_control', 'cacheControl']);
  if (cacheControl === true) {
    return { mode: 'cache_control', supported: true };
  }
  const promptCacheKey = firstBoolean(fields, ['prompt_cache_key', 'promptCacheKey']);
  if (promptCacheKey === true) return { mode: 'prompt_cache_key', supported: true };

  for (const field of fields) {
    if (field === undefined) continue;
    for (const key of ['cache', 'prompt_cache', 'promptCache']) {
      const value = field[key];
      if (typeof value === 'boolean') {
        return value ? { mode: 'unknown', supported: true } : { mode: 'none', supported: false };
      }
      const cache = asRecord(value);
      if (cache === undefined) continue;
      const modeRaw = cache.mode;
      const mode =
        modeRaw === 'cache_control' ||
        modeRaw === 'prompt_cache_key' ||
        modeRaw === 'none' ||
        modeRaw === 'unknown'
          ? modeRaw
          : undefined;
      const supported =
        typeof cache.supported === 'boolean'
          ? cache.supported
          : typeof cache.enabled === 'boolean'
            ? cache.enabled
            : undefined;
      if (mode !== undefined || supported !== undefined) {
        return {
          mode: mode ?? (supported === false ? 'none' : 'unknown'),
          supported: supported ?? (mode === 'none' ? false : mode === undefined ? null : true),
        };
      }
    }
  }
  const supportsCache = firstBoolean(fields, ['supports_cache', 'supportsCache']);
  if (supportsCache !== undefined) {
    return supportsCache
      ? { mode: 'unknown', supported: true }
      : { mode: 'none', supported: false };
  }
  return undefined;
}

function entrySources(entry: RawEntry): readonly (Record<string, unknown> | undefined)[] {
  return [
    entry,
    asRecord(entry.capabilities),
    asRecord(entry.capability),
    asRecord(entry.limits),
    asRecord(entry.metadata),
  ];
}

function viewFromEntry(entry: RawEntry, id: string, asOf: string): ModelChoiceView {
  const sources = entrySources(entry);
  const contextWindow = firstNumber(sources, [
    'contextWindow',
    'context_window',
    'context_window_tokens',
    'context_length',
    'contextLength',
    'max_context_length',
    'max_input_tokens',
    'input_token_limit',
  ]);
  const maxOutputTokens = firstNumber(sources, [
    'maxOutputTokens',
    'max_output_tokens',
    'max_completion_tokens',
    'output_token_limit',
    'maxTokens',
    'max_tokens',
  ]);
  const imageBoolean = firstBoolean(sources, [
    'imageInput',
    'image_input',
    'vision',
    'supports_vision',
    'supportsVision',
    'supports_images',
    'supportsImageInput',
    'multimodal',
  ]);
  const imageInput = imageBoolean ?? modalitiesImage(sources);
  const tools = firstBoolean(sources, [
    'tools',
    'tool_calling',
    'tool_calls',
    'toolCalls',
    'function_calling',
    'functionCalling',
    'supports_tools',
    'supportsTools',
  ]);
  const pricing = pricingFactOf(sources);
  const cache = cacheFactOf(sources);
  const name = stringOf(entry.name) ?? stringOf(entry.display_name) ?? id;
  return {
    id,
    name,
    contextWindow: contextWindow === undefined ? unknownFact() : reportedFact(contextWindow, asOf),
    maxOutputTokens:
      maxOutputTokens === undefined ? unknownFact() : reportedFact(maxOutputTokens, asOf),
    imageInput: imageInput === undefined ? unknownFact() : reportedFact(imageInput, asOf),
    tools: tools === undefined ? unknownFact() : reportedFact(tools, asOf),
    pricing: pricing === undefined ? unknownFact() : reportedFact(pricing, asOf),
    cache: cache === undefined ? unknownFact() : reportedFact(cache, asOf),
    status: 'candidate',
  };
}

function parseModelEntries(
  payload: unknown,
  asOf: string,
  excludeCredential?: string,
): { ok: true; views: ModelChoiceView[] } | { ok: false } {
  const root = asRecord(payload);
  if (root === undefined) return { ok: false };
  const data = root.data;
  if (!Array.isArray(data)) return { ok: false };
  const seen = new Set<string>();
  const views: ModelChoiceView[] = [];
  for (const item of data) {
    const entry = asRecord(item);
    const rawId = entry?.id;
    if (entry === undefined || typeof rawId !== 'string' || rawId.trim().length === 0) continue;
    // Exact-case IDs are preserved.  Dedupe deterministically by exact ID.
    if (seen.has(rawId) || (excludeCredential !== undefined && rawId.includes(excludeCredential)))
      continue;
    const view = viewFromEntry(entry, rawId, asOf);
    if (excludeCredential !== undefined && view.name.includes(excludeCredential)) continue;
    seen.add(rawId);
    views.push(view);
  }
  if (views.length === 0 && data.length > 0) return { ok: false };
  return { ok: true, views };
}

/* ----------------------------------------------------------- recommendation */

function pricingKnown(view: ModelChoiceView): ModelPricingFact | null {
  return view.pricing.value;
}

function isVerified(view: ModelChoiceView): boolean {
  return view.status === 'verified' && view.verification?.ok !== false;
}

export type ModelRecommendation = {
  readonly recommendedId?: string;
  readonly reasons: readonly string[];
  readonly excluded: readonly { readonly id: string; readonly reasons: readonly string[] }[];
  readonly ranked: readonly ModelChoiceView[];
};

function compareIds(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/**
 * Exclude explicitly unsupported models, then prefer verified capabilities,
 * satisfying context, known lower cost and stable exact ID ordering.  Unknown
 * facts leave a model as a candidate; they never exclude it.
 */
export function recommendModel(
  models: readonly ModelChoiceView[],
  requirements: RequiredModelCapabilities = DEFAULT_REQUIRED_CAPABILITIES,
): ModelRecommendation {
  const excluded: { id: string; reasons: string[] }[] = [];
  const candidates: {
    view: ModelChoiceView;
    verified: boolean;
    contextSatisfied: boolean;
    unknownCapabilities: number;
    cost: number | null;
  }[] = [];

  for (const view of models) {
    const reasons: string[] = [];
    if (view.verification !== undefined && !view.verification.ok) {
      reasons.push('verification_failed');
    }
    const requiredBooleans: readonly [string, boolean | undefined, Fact<boolean>][] = [
      ['image', requirements.imageInput, view.imageInput],
      ['tools', requirements.tools, view.tools],
    ];
    let unknownCapabilities = 0;
    for (const [label, required, fact] of requiredBooleans) {
      if (required !== true) continue;
      if (fact.value === false) reasons.push(`${label}_unsupported`);
      else if (fact.value === null) unknownCapabilities += 1;
    }
    const minContext = requirements.minContextWindow;
    const context = view.contextWindow.value;
    let contextSatisfied = false;
    if (minContext !== undefined) {
      if (context !== null && context < minContext) reasons.push('context_too_small');
      else if (context !== null && context >= minContext) contextSatisfied = true;
    } else if (context !== null && context > 0) {
      contextSatisfied = true;
    }
    if (reasons.length > 0) {
      excluded.push({ id: view.id, reasons });
      continue;
    }
    const pricing = pricingKnown(view);
    const cost = pricing === null ? null : pricing.inputPerMTok + pricing.outputPerMTok;
    candidates.push({
      view,
      verified: isVerified(view),
      contextSatisfied,
      unknownCapabilities,
      cost,
    });
  }

  candidates.sort((left, right) => {
    if (left.verified !== right.verified) return left.verified ? -1 : 1;
    if (left.contextSatisfied !== right.contextSatisfied) {
      return left.contextSatisfied ? -1 : 1;
    }
    if (left.unknownCapabilities !== right.unknownCapabilities) {
      return left.unknownCapabilities - right.unknownCapabilities;
    }
    if (left.cost !== null && right.cost !== null && left.cost !== right.cost) {
      return left.cost - right.cost;
    }
    if (left.cost !== null && right.cost === null) return -1;
    if (left.cost === null && right.cost !== null) return 1;
    return compareIds(left.view.id, right.view.id);
  });

  const reasons: string[] = [];
  for (const item of excluded) {
    reasons.push(`excluded:${item.id}:${item.reasons.join(',')}`);
  }
  const winner = candidates[0];
  if (winner === undefined) {
    reasons.push('no_compatible_model');
    return { reasons, excluded, ranked: [] };
  }
  reasons.push(`recommended:${winner.view.id}`);
  if (winner.verified) reasons.push('verified_capabilities');
  if (winner.contextSatisfied) reasons.push('context_window_satisfied');
  if (winner.unknownCapabilities > 0) reasons.push('candidate_unverified_capabilities');
  if (winner.cost !== null) reasons.push('known_cost');
  reasons.push('stable_id_sort');
  // `ranked` keeps all compatible candidates in selection order.
  return {
    recommendedId: winner.view.id,
    reasons,
    excluded,
    ranked: candidates.map((item) => item.view),
  };
}

export function factsOfChoice(choice: ModelChoice): ModelChoiceFacts {
  if (choice.facts !== undefined) return choice.facts;
  const pricing =
    choice.inputPerMTok !== null && choice.outputPerMTok !== null
      ? configuredFact<ModelPricingFact>({
          inputPerMTok: choice.inputPerMTok,
          outputPerMTok: choice.outputPerMTok,
          cacheReadPerMTok: choice.cacheReadPerMTok,
          cacheWritePerMTok: choice.cacheWritePerMTok,
          currency: 'USD',
        })
      : unknownFact<ModelPricingFact>();
  return {
    contextWindow:
      choice.contextWindow > 0 ? configuredFact(choice.contextWindow) : unknownFact<number>(),
    maxOutputTokens:
      choice.maxOutputTokens > 0 ? configuredFact(choice.maxOutputTokens) : unknownFact<number>(),
    imageInput: configuredFact(choice.imageInput),
    tools: unknownFact<boolean>(),
    pricing,
    cache: unknownFact<ModelCacheFact>(),
  };
}

export function viewOfChoice(choice: ModelChoice): ModelChoiceView {
  const facts = factsOfChoice(choice);
  return {
    id: choice.id,
    name: choice.name,
    contextWindow: facts.contextWindow,
    maxOutputTokens: facts.maxOutputTokens,
    imageInput: facts.imageInput,
    tools: facts.tools,
    pricing: facts.pricing,
    cache: facts.cache,
    status: choice.status ?? 'candidate',
    ...(choice.verification === undefined ? {} : { verification: choice.verification }),
  };
}

export type ModelChoiceFallbackConfig = {
  readonly contextWindowTokens?: number | undefined;
  readonly maxOutputTokens?: number | undefined;
  readonly imageInput?: boolean | undefined;
};

export function toModelChoice(
  view: ModelChoiceView,
  fallback: ModelChoiceFallbackConfig = {},
): ModelRuntimeChoice {
  const pricing = view.pricing.value;
  const context =
    view.contextWindow.value ?? fallback.contextWindowTokens ?? CONSERVATIVE_CONTEXT_WINDOW;
  const output = view.maxOutputTokens.value ?? fallback.maxOutputTokens ?? CONSERVATIVE_MAX_OUTPUT;
  return {
    id: view.id,
    name: view.name,
    contextWindow: context,
    maxOutputTokens: output,
    imageInput: view.imageInput.value ?? fallback.imageInput ?? false,
    inputPerMTok: pricing?.inputPerMTok ?? null,
    outputPerMTok: pricing?.outputPerMTok ?? null,
    cacheReadPerMTok: pricing?.cacheReadPerMTok ?? null,
    cacheWritePerMTok: pricing?.cacheWritePerMTok ?? null,
    tools: view.tools.value ?? false,
    facts: {
      contextWindow: view.contextWindow,
      maxOutputTokens: view.maxOutputTokens,
      imageInput: view.imageInput,
      tools: view.tools,
      pricing: view.pricing,
      cache: view.cache,
    },
    status: view.status,
    ...(view.verification === undefined ? {} : { verification: view.verification }),
  };
}

/* ---------------------------------------------------------- credential stage */

export type CredentialScopeClock = { now(): number };

export type StageCredentialInput = {
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly endpointId: string;
  readonly revision?: number;
  readonly senderId?: string;
  readonly windowId?: string;
  readonly ttlMs?: number;
};

export type CredentialBinding = {
  readonly baseUrl: string;
  readonly endpointId: string;
  readonly senderId?: string;
  readonly revision?: number;
};

type StagedEntry = {
  readonly id: string;
  readonly secret: string;
  readonly baseUrl: string;
  readonly endpointId: string;
  readonly senderId?: string;
  readonly revision?: number;
  readonly expiresAt: number;
  readonly token: symbol;
};

export type CredentialStageDiagnosis =
  | { readonly ok: true; readonly secret: string; readonly token: symbol }
  | { readonly ok: false; readonly reason: 'missing' | 'expired' | 'scope_mismatch' };

export const DEFAULT_CREDENTIAL_TTL_MS = 5 * 60_000;
const MAX_STAGED_CREDENTIALS = 64;

/**
 * Short-lived, address- and sender-bound main-process credential handles.
 * Secrets never leave this store except through `resolve`/`diagnose` for the
 * matching binding; invalidation clears the secret immediately.
 */
export class CredentialStage {
  private readonly entries = new Map<string, StagedEntry>();
  private readonly clock: CredentialScopeClock;
  private readonly defaultTtlMs: number;
  private readonly maxEntries: number;

  constructor(
    options: {
      readonly clock?: CredentialScopeClock;
      readonly ttlMs?: number;
      readonly maxEntries?: number;
    } = {},
  ) {
    this.clock = options.clock ?? { now: () => Date.now() };
    this.defaultTtlMs = options.ttlMs ?? DEFAULT_CREDENTIAL_TTL_MS;
    this.maxEntries = options.maxEntries ?? MAX_STAGED_CREDENTIALS;
  }

  get size(): number {
    this.prune();
    return this.entries.size;
  }

  stage(input: StageCredentialInput): string {
    const secret = input.apiKey.trim();
    if (secret.length === 0) {
      throw new CapyAgentError(ERROR.MODEL_AUTH_FAILED, 'no model API key');
    }
    const endpointId = input.endpointId.trim();
    if (endpointId.length === 0) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'endpointId 不能为空', {
        detail: 'endpointId',
      });
    }
    const base = checkDiscoveryBaseUrl(input.baseUrl);
    if (!base.ok) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, base.message, {
        detail: base.code,
      });
    }
    if (input.revision !== undefined && (!Number.isInteger(input.revision) || input.revision < 0)) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'revision 必须是非负整数', {
        detail: 'revision',
      });
    }
    const senderId = input.senderId ?? input.windowId;
    this.prune();
    // One active handle per sender/address: a new key, address or sender
    // window invalidates the previous handle immediately (RF1).
    for (const [id, entry] of this.entries) {
      if (senderId !== undefined && entry.senderId === senderId) {
        this.entries.delete(id);
        continue;
      }
      if (
        (senderId === undefined || entry.senderId === undefined) &&
        entry.baseUrl === base.normalized &&
        entry.endpointId === endpointId
      ) {
        this.entries.delete(id);
      }
    }
    const now = this.clock.now();
    const id = randomUUID();
    const token = Symbol(id);
    const ttlMs = Math.max(1, Math.min(input.ttlMs ?? this.defaultTtlMs, 60 * 60_000));
    this.entries.set(id, {
      id,
      secret,
      baseUrl: base.normalized,
      endpointId,
      ...(senderId === undefined ? {} : { senderId }),
      ...(input.revision === undefined ? {} : { revision: input.revision }),
      expiresAt: now + ttlMs,
      token,
    });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    return id;
  }

  diagnose(credentialId: string, binding: CredentialBinding): CredentialStageDiagnosis {
    const entry = this.entries.get(credentialId);
    if (entry === undefined) return { ok: false, reason: 'missing' };
    if (entry.expiresAt <= this.clock.now()) {
      this.entries.delete(credentialId);
      return { ok: false, reason: 'expired' };
    }
    const base = checkDiscoveryBaseUrl(binding.baseUrl);
    if (!base.ok) return { ok: false, reason: 'scope_mismatch' };
    const endpointId = binding.endpointId.trim();
    if (endpointId.length === 0) return { ok: false, reason: 'scope_mismatch' };
    if (entry.baseUrl !== base.normalized) return { ok: false, reason: 'scope_mismatch' };
    if (entry.endpointId !== endpointId) return { ok: false, reason: 'scope_mismatch' };
    if (entry.senderId !== undefined && entry.senderId !== binding.senderId) {
      return { ok: false, reason: 'scope_mismatch' };
    }
    if (
      entry.revision !== undefined &&
      binding.revision !== undefined &&
      entry.revision !== binding.revision
    ) {
      return { ok: false, reason: 'scope_mismatch' };
    }
    return { ok: true, secret: entry.secret, token: entry.token };
  }

  resolve(credentialId: string, binding: CredentialBinding): string | undefined {
    const diagnosis = this.diagnose(credentialId, binding);
    return diagnosis.ok ? diagnosis.secret : undefined;
  }

  isCurrent(credentialId: string, token: symbol): boolean {
    const entry = this.entries.get(credentialId);
    if (entry === undefined || entry.token !== token) return false;
    if (entry.expiresAt <= this.clock.now()) {
      this.entries.delete(credentialId);
      return false;
    }
    return true;
  }

  invalidate(credentialId: string): void {
    this.entries.delete(credentialId);
  }

  invalidateSender(senderId: string): number {
    let removed = 0;
    for (const [id, entry] of this.entries) {
      if (entry.senderId === senderId) {
        this.entries.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  invalidateAddress(rawBaseUrl: string): number {
    const base = checkDiscoveryBaseUrl(rawBaseUrl);
    if (!base.ok) return 0;
    let removed = 0;
    for (const [id, entry] of this.entries) {
      if (entry.baseUrl === base.normalized) {
        this.entries.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  /** Rollback/config change: handles bound to an older revision are dead. */
  invalidateBelowRevision(revision: number): number {
    let removed = 0;
    for (const [id, entry] of this.entries) {
      if (entry.revision !== undefined && entry.revision < revision) {
        this.entries.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  clear(): void {
    this.entries.clear();
  }

  private prune(): void {
    const now = this.clock.now();
    for (const [id, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(id);
    }
  }
}

export const modelCredentialStage = new CredentialStage();

export function stageModelCredential(input: StageCredentialInput): string {
  return modelCredentialStage.stage(input);
}

export function revokeModelCredential(credentialId: string): void {
  modelCredentialStage.invalidate(credentialId);
}

export function revokeModelCredentialsForSender(senderId: string): number {
  return modelCredentialStage.invalidateSender(senderId);
}

export function revokeModelCredentialsForAddress(baseUrl: string): number {
  return modelCredentialStage.invalidateAddress(baseUrl);
}

export function revokeModelCredentialsBelowRevision(revision: number): number {
  return modelCredentialStage.invalidateBelowRevision(revision);
}

export function clearModelCredentials(): void {
  modelCredentialStage.clear();
}

export function stagedModelCredentialCount(): number {
  return modelCredentialStage.size;
}

/**
 * Structural adapter for T03 `ConfigAuthority.snapshot(rev)` / `RunConfig`.
 * The secret is read through `resolveApiKey()` (which enforces revocation and
 * endpoint scope) and immediately bound into a short-lived staged handle.
 */
export type ConfigSnapshotLike = {
  readonly endpoint: { readonly id: string; readonly baseUrl: string };
  readonly rev?: number;
  readonly revision?: number;
  resolveApiKey(): Promise<string>;
};

export async function stageSnapshotCredential(
  snapshot: ConfigSnapshotLike,
  options: {
    readonly revision?: number;
    readonly senderId?: string;
    readonly windowId?: string;
    readonly ttlMs?: number;
    readonly stage?: CredentialStage;
  } = {},
): Promise<string> {
  const revision = options.revision ?? snapshot.rev ?? snapshot.revision;
  if (revision === undefined) {
    throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'snapshot 缺少 revision', {
      detail: 'revision',
    });
  }
  const apiKey = await snapshot.resolveApiKey();
  const target = options.stage ?? modelCredentialStage;
  return target.stage({
    apiKey,
    baseUrl: snapshot.endpoint.baseUrl,
    endpointId: snapshot.endpoint.id,
    revision,
    ...(options.senderId === undefined ? {} : { senderId: options.senderId }),
    ...(options.windowId === undefined ? {} : { windowId: options.windowId }),
    ...(options.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }),
  });
}

/* --------------------------------------------------------------- discovery */

export type DiscoveryClockOptions = {
  readonly now: () => number;
};

export type DiscoverModelsInput = {
  readonly baseUrl: string;
  readonly endpointId: string;
  readonly credentialId: string;
  readonly revision: number;
  readonly senderId?: string;
  readonly windowId?: string;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly requiredCapabilities?: RequiredModelCapabilities;
  readonly probeModelId?: string;
  readonly probe?: boolean;
  readonly recordPath?: string;
  readonly clock?: DiscoveryClockOptions;
  readonly fetchImpl?: FetchLike;
  readonly stage?: CredentialStage;
};

export type ProbeModelInput = {
  readonly baseUrl: string;
  readonly endpointId: string;
  readonly credentialId: string;
  readonly revision: number;
  readonly modelId: string;
  readonly senderId?: string;
  readonly windowId?: string;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly requiredCapabilities?: RequiredModelCapabilities;
  readonly recordPath?: string;
  readonly clock?: DiscoveryClockOptions;
  readonly fetchImpl?: FetchLike;
  readonly stage?: CredentialStage;
};

export type DiscoverWithApiKeyInput = {
  readonly baseUrl: string;
  readonly endpointId: string;
  readonly apiKey: string;
  readonly excludeCredentialEcho?: boolean;
  readonly revision: number;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly requiredCapabilities?: RequiredModelCapabilities;
  readonly probeModelId?: string;
  readonly probe?: boolean;
  readonly recordPath?: string;
  readonly clock?: DiscoveryClockOptions;
  readonly fetchImpl?: FetchLike;
  readonly credentialGuard?: { readonly isCurrent: () => boolean };
  readonly pricing?: ModelPricingFact | null;
};

function isoAt(clock: DiscoveryClockOptions | undefined): string {
  return new Date((clock ?? { now: () => Date.now() }).now()).toISOString();
}

function failureDiscovery(args: {
  readonly revision: number;
  readonly requestId: string;
  readonly at: string;
  readonly path: string;
  readonly code: DiscoveryErrorCode;
  readonly message: string;
  readonly actions?: readonly DiscoveryAction[];
  readonly httpStatus?: number;
  readonly reasons?: readonly string[];
  readonly models?: readonly ModelChoiceView[];
  readonly catalogReadable?: boolean;
  readonly usable?: boolean;
  readonly probe?: ModelProbe;
  readonly requestedModelId?: string;
}): Discovery {
  return {
    revision: args.revision,
    status: 'failed',
    models: args.models ?? [],
    errorCode: args.code,
    message: args.message,
    requestId: args.requestId,
    path: args.path,
    reasons: args.reasons ?? [],
    catalogReadable: args.catalogReadable ?? false,
    at: args.at,
    ...(args.actions === undefined ? {} : { actions: args.actions }),
    ...(args.httpStatus === undefined ? {} : { httpStatus: args.httpStatus }),
    ...(args.usable === undefined ? {} : { usable: args.usable }),
    ...(args.probe === undefined ? {} : { probe: args.probe }),
    ...(args.requestedModelId === undefined ? {} : { requestedModelId: args.requestedModelId }),
  };
}

function credentialFailure(args: {
  readonly revision: number;
  readonly requestId: string;
  readonly at: string;
  readonly path: string;
  readonly reason: 'missing' | 'expired' | 'scope_mismatch';
}): Discovery {
  if (args.reason === 'missing') {
    return failureDiscovery({
      ...args,
      code: 'credential_missing',
      message: '未找到模型凭据；请重新输入 Key',
      actions: actionsOf('change_key'),
    });
  }
  if (args.reason === 'expired') {
    return failureDiscovery({
      ...args,
      code: 'credential_expired',
      message: '模型凭据句柄已过期；请重新输入 Key',
      actions: actionsOf('change_key'),
    });
  }
  return failureDiscovery({
    ...args,
    code: 'credential_scope_mismatch',
    message: '模型凭据与当前地址、窗口或配置版本不匹配；请重新输入 Key',
    actions: actionsOf('change_key', 'check_address'),
  });
}

function estimateProbeCost(
  required: RequiredModelCapabilities,
  pricing: ModelPricingFact | null,
): ProbeCostEstimate {
  const inputTokens =
    24 + (required.imageInput === true ? 256 : 0) + (required.tools === true ? 96 : 0);
  const outputTokens = 16;
  const costUsd =
    pricing === null
      ? null
      : (inputTokens / 1_000_000) * pricing.inputPerMTok +
        (outputTokens / 1_000_000) * pricing.outputPerMTok;
  return { inputTokens, outputTokens, costUsd };
}

function probeFailure(args: {
  readonly modelId: string;
  readonly requestId: string;
  readonly at: string;
  readonly latencyMs: number;
  readonly costEstimate: ProbeCostEstimate;
  readonly code: DiscoveryErrorCode;
  readonly message: string;
  readonly actions?: readonly DiscoveryAction[];
  readonly httpStatus?: number;
  readonly usage?: ModelProbeUsage;
  readonly reasoning?: Fact<boolean>;
  readonly tools?: Fact<boolean>;
  readonly imageInput?: Fact<boolean>;
}): ModelProbe {
  return {
    ok: false,
    modelId: args.modelId,
    requestId: args.requestId,
    at: args.at,
    reasoning: args.reasoning ?? unknownFact(),
    tools: args.tools ?? unknownFact(),
    imageInput: args.imageInput ?? unknownFact(),
    costEstimate: args.costEstimate,
    latencyMs: args.latencyMs,
    errorCode: args.code,
    message: args.message,
    ...(args.actions === undefined ? {} : { actions: args.actions }),
    ...(args.httpStatus === undefined ? {} : { httpStatus: args.httpStatus }),
    ...(args.usage === undefined ? {} : { usage: args.usage }),
  };
}

function usageOfPayload(
  payload: unknown,
  pricing: ModelPricingFact | null,
): ModelProbeUsage | undefined {
  const root = asRecord(payload);
  const usage = asRecord(root?.usage);
  if (usage === undefined) return undefined;
  const input =
    nonNegativeNumberOf(usage.prompt_tokens) ?? nonNegativeNumberOf(usage.input_tokens) ?? null;
  const output =
    nonNegativeNumberOf(usage.completion_tokens) ??
    nonNegativeNumberOf(usage.output_tokens) ??
    null;
  const total =
    nonNegativeNumberOf(usage.total_tokens) ??
    (input !== null && output !== null ? input + output : null);
  const cacheRead = nonNegativeNumberOf(usage.cache_read_input_tokens) ?? 0;
  const cacheWrite = nonNegativeNumberOf(usage.cache_creation_input_tokens) ?? 0;
  const costUsd =
    pricing === null || input === null || output === null
      ? null
      : ((input - cacheRead) / 1_000_000) * pricing.inputPerMTok +
        (output / 1_000_000) * pricing.outputPerMTok +
        (pricing.cacheReadPerMTok === null
          ? 0
          : (cacheRead / 1_000_000) * pricing.cacheReadPerMTok) +
        (pricing.cacheWritePerMTok === null
          ? 0
          : (cacheWrite / 1_000_000) * pricing.cacheWritePerMTok);
  return {
    inputTokens: input,
    outputTokens: output,
    totalTokens: total,
    costUsd,
  };
}

function errorDetailOfPayload(payload: unknown): string {
  const root = asRecord(payload);
  const error = asRecord(root?.error);
  const detail = error?.message ?? root?.message ?? root?.error;
  return typeof detail === 'string' ? detail.toLowerCase() : '';
}

const PROBE_IMAGE_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

/**
 * Minimal, side-effect-free verification request: one tiny completion with
 * short max_tokens, asking for a JSON marker.  When required, it includes a
 * tool declaration and/or a 1x1 image part to verify those wire capabilities.
 */
export async function probeWithApiKey(
  input: DiscoverWithApiKeyInput & { readonly modelId: string },
  signal: AbortSignal,
): Promise<ModelProbe> {
  const clock = input.clock ?? { now: () => Date.now() };
  const at = isoAt(clock);
  const requestId = randomUUID();
  const started = clock.now();
  const required = input.requiredCapabilities ?? DEFAULT_REQUIRED_CAPABILITIES;
  const pricing = input.pricing ?? null;
  const costEstimate = estimateProbeCost(required, pricing);
  const modelId = input.modelId;
  if (modelId.trim().length === 0) {
    return probeFailure({
      modelId,
      requestId,
      at,
      latencyMs: 0,
      costEstimate,
      code: 'model_not_found',
      message: '模型 ID 不能为空；请输入精确模型 ID 后重试',
      actions: actionsOf('check_address'),
    });
  }
  const base = checkDiscoveryBaseUrl(input.baseUrl);
  if (!base.ok) {
    return probeFailure({
      modelId,
      requestId,
      at,
      latencyMs: 0,
      costEstimate,
      code: base.code,
      message: base.message,
      actions: base.actions,
    });
  }
  if (input.credentialGuard !== undefined && !input.credentialGuard.isCurrent()) {
    return probeFailure({
      modelId,
      requestId,
      at,
      latencyMs: 0,
      costEstimate,
      code: 'credential_stale',
      message: '模型凭据已失效；请重新输入 Key',
      actions: actionsOf('change_key'),
    });
  }
  const apiKey = input.apiKey.trim();
  if (apiKey.length === 0) {
    return probeFailure({
      modelId,
      requestId,
      at,
      latencyMs: 0,
      costEstimate,
      code: 'credential_missing',
      message: '未找到模型凭据；请重新输入 Key',
      actions: actionsOf('change_key'),
    });
  }

  const text = 'Reply with exactly one JSON object: {"ok":true}. Do not call any tools.';
  const content =
    required.imageInput === true
      ? [
          { type: 'text', text },
          {
            type: 'image_url',
            image_url: { url: `data:image/png;base64,${PROBE_IMAGE_BASE64}` },
          },
        ]
      : text;
  const body: Record<string, unknown> = {
    model: modelId,
    messages: [{ role: 'user', content }],
    max_tokens: 16,
    temperature: 0,
    stream: false,
  };
  if (required.tools === true) {
    body.tools = [
      {
        type: 'function',
        function: {
          name: 'capyagent_probe',
          description: 'Return {"ok":true}; never performs side effects.',
          parameters: {
            type: 'object',
            properties: { ok: { type: 'boolean' } },
            required: ['ok'],
            additionalProperties: false,
          },
        },
      },
    ];
    body.tool_choice = 'auto';
  }

  const headers: Record<string, string> = {
    accept: 'application/json',
    'content-type': 'application/json',
    authorization: `Bearer ${apiKey}`,
    'x-request-id': requestId,
  };
  const outcome = await fetchText({
    url: base.chatUrl,
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal,
    timeoutMs: input.timeoutMs ?? DISCOVERY_REQUEST_TIMEOUT_MS,
    maxBytes: input.maxResponseBytes ?? DISCOVERY_MAX_RESPONSE_BYTES,
    fetchImpl: input.fetchImpl ?? fetchModelEndpoint,
  });
  const latencyMs = Math.max(0, clock.now() - started);
  if (input.credentialGuard !== undefined && !input.credentialGuard.isCurrent()) {
    return probeFailure({
      modelId,
      requestId,
      at,
      latencyMs,
      costEstimate,
      code: 'credential_stale',
      message: '模型凭据已失效；请重新输入 Key',
      actions: actionsOf('change_key'),
    });
  }
  if (!outcome.ok) {
    const rejected = outcome.status === 400 || outcome.status === 422;
    const detail =
      outcome.detailText === undefined
        ? ''
        : (() => {
            const parsedDetail = parseJson(outcome.detailText);
            return parsedDetail.ok
              ? errorDetailOfPayload(parsedDetail.value)
              : outcome.detailText.toLowerCase();
          })();
    const imageUnsupported = /image|vision|multimodal/.test(detail);
    const toolsUnsupported = /tool|function|tool_choice/.test(detail);
    const mapped = rejected
      ? 'probe_rejected'
      : outcome.code === 'models_not_supported'
        ? 'model_not_found'
        : outcome.code;
    return probeFailure({
      modelId,
      requestId,
      at,
      latencyMs,
      costEstimate,
      code: mapped,
      message:
        mapped === 'model_not_found'
          ? `模型 ${modelId} 不存在或已下架（HTTP ${outcome.status ?? 404}）；请重新选择模型`
          : mapped === 'probe_rejected'
            ? `模型 ${modelId} 拒绝了最小探测请求（HTTP ${outcome.status ?? 400}）；请检查模型能力或更换模型`
            : outcome.message,
      actions:
        mapped === 'model_not_found'
          ? actionsOf('check_address', 'change_key')
          : mapped === 'probe_rejected'
            ? actionsOf('retry', 'check_address', 'change_key')
            : outcome.actions,
      ...(outcome.status === undefined ? {} : { httpStatus: outcome.status }),
      ...(required.imageInput === true && imageUnsupported
        ? { imageInput: measuredFact(false, at) }
        : {}),
      ...(required.tools === true && toolsUnsupported ? { tools: measuredFact(false, at) } : {}),
    });
  }
  const parsed = parseJson(outcome.text);
  if (!parsed.ok) {
    return probeFailure({
      modelId,
      requestId,
      at,
      latencyMs,
      costEstimate,
      code: 'invalid_response',
      message: '探测响应不是合法 JSON；请检查端点地址',
      actions: actionsOf('check_address'),
      httpStatus: outcome.status,
    });
  }
  const root = asRecord(parsed.value);
  const choices = root?.choices;
  const firstChoice = Array.isArray(choices) ? asRecord(choices[0]) : undefined;
  const message = asRecord(firstChoice?.message);
  if (root === undefined || firstChoice === undefined || message === undefined) {
    const detail = errorDetailOfPayload(parsed.value);
    const failureUsage = usageOfPayload(parsed.value, pricing);
    return probeFailure({
      modelId,
      requestId,
      at,
      latencyMs,
      costEstimate,
      code: 'invalid_response',
      message:
        detail.length > 0
          ? `探测请求被端点拒绝：${detail}；请重试、检查地址或更换 Key`
          : '探测响应缺少 choices[0].message；请检查端点兼容性',
      actions: actionsOf('check_address', 'retry'),
      httpStatus: outcome.status,
      ...(failureUsage === undefined ? {} : { usage: failureUsage }),
    });
  }
  const contentText =
    typeof message.content === 'string'
      ? message.content
      : Array.isArray(message.content)
        ? message.content
            .map((part) => {
              const record = asRecord(part);
              return typeof record?.text === 'string' ? record.text : '';
            })
            .join('')
        : '';
  const hasToolCalls = Array.isArray(message.tool_calls) || message.function_call !== undefined;
  const hasReasoning =
    typeof message.reasoning_content === 'string' ||
    typeof message.reasoning === 'string' ||
    contentText.trim().length > 0 ||
    hasToolCalls;
  const usage = usageOfPayload(parsed.value, pricing);
  if (!hasReasoning) {
    return probeFailure({
      modelId,
      requestId,
      at,
      latencyMs,
      costEstimate,
      code: 'probe_rejected',
      message: `模型 ${modelId} 未返回推理或文本响应；请更换模型`,
      actions: actionsOf('retry', 'check_address', 'change_key'),
      httpStatus: outcome.status,
      reasoning: measuredFact(false, at),
      ...(usage === undefined ? {} : { usage }),
    });
  }
  return {
    ok: true,
    modelId,
    requestId,
    at,
    reasoning: measuredFact(hasReasoning, at),
    tools: required.tools === true ? measuredFact(true, at) : unknownFact<boolean>(),
    imageInput: required.imageInput === true ? measuredFact(true, at) : unknownFact<boolean>(),
    costEstimate,
    latencyMs,
    httpStatus: outcome.status,
    ...(usage === undefined ? {} : { usage }),
  };
}

function updateViewWithProbe(
  view: ModelChoiceView,
  probe: ModelProbe,
  at: string,
): ModelChoiceView {
  const verification: ModelVerification = {
    ok: probe.ok,
    requestId: probe.requestId,
    requestedModelId: probe.modelId,
    reasoning: probe.reasoning,
    tools: probe.tools,
    imageInput: probe.imageInput,
    costEstimate: probe.costEstimate,
    at,
    ...(probe.usage === undefined ? {} : { usage: probe.usage }),
    ...(probe.errorCode === undefined ? {} : { errorCode: probe.errorCode }),
    ...(probe.message === undefined ? {} : { message: probe.message }),
  };
  if (!probe.ok) {
    return { ...view, verification };
  }
  return {
    ...view,
    status: 'verified',
    verification,
    ...(probe.imageInput.value === null
      ? {}
      : { imageInput: measuredFact(probe.imageInput.value, at) }),
    ...(probe.tools.value === null ? {} : { tools: measuredFact(probe.tools.value, at) }),
  };
}

export type DiscoveryRecord = {
  readonly schemaVersion: 1;
  readonly at: string;
  readonly revision: number;
  readonly path: string;
  readonly status: DiscoveryStatus;
  readonly recommendedId?: string;
  readonly errorCode?: DiscoveryErrorCode;
  readonly reasons: readonly string[];
  readonly requestId: string;
  readonly catalogReadable: boolean;
  readonly usable?: boolean;
  readonly requestedModelId?: string;
  readonly probeRequestId?: string;
  readonly probeOk?: boolean;
};

export function discoveryRecordOf(discovery: Discovery): DiscoveryRecord {
  return {
    schemaVersion: 1,
    at: discovery.at,
    revision: discovery.revision,
    path: discovery.path,
    status: discovery.status,
    reasons: discovery.reasons,
    requestId: discovery.requestId,
    catalogReadable: discovery.catalogReadable,
    ...(discovery.recommendedId === undefined ? {} : { recommendedId: discovery.recommendedId }),
    ...(discovery.errorCode === undefined ? {} : { errorCode: discovery.errorCode }),
    ...(discovery.usable === undefined ? {} : { usable: discovery.usable }),
    ...(discovery.requestedModelId === undefined
      ? {}
      : { requestedModelId: discovery.requestedModelId }),
    ...(discovery.probe === undefined
      ? {}
      : { probeRequestId: discovery.probe.requestId, probeOk: discovery.probe.ok }),
  };
}

export async function writeDiscoveryRecord(filePath: string, discovery: Discovery): Promise<void> {
  const target = path.resolve(filePath);
  await mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.tmp-${process.pid}-${randomUUID()}`;
  await writeFile(temporary, `${JSON.stringify(discoveryRecordOf(discovery), null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  await rename(temporary, target);
}

function entryForView(
  entries: readonly ModelChoiceView[],
  entryId: string,
): ModelChoiceView | undefined {
  return entries.find((entry) => entry.id === entryId);
}

export async function discoverWithApiKey(
  options: DiscoverWithApiKeyInput,
  signal: AbortSignal,
): Promise<Discovery> {
  const clock = options.clock ?? { now: () => Date.now() };
  const at = isoAt(clock);
  const requestId = randomUUID();
  const revision = options.revision;
  if (!Number.isInteger(revision) || revision < 0) {
    return failureDiscovery({
      revision,
      requestId,
      at,
      path: '',
      code: 'invalid_revision',
      message: '配置版本 revision 必须是非负整数；请重试',
      actions: actionsOf('retry'),
    });
  }
  const base = checkDiscoveryBaseUrl(options.baseUrl);
  if (!base.ok) {
    return failureDiscovery({
      revision,
      requestId,
      at,
      path: '',
      code: base.code,
      message: base.message,
      actions: base.actions,
    });
  }
  const endpointId = options.endpointId.trim();
  if (endpointId.length === 0) {
    return failureDiscovery({
      revision,
      requestId,
      at,
      path: base.path,
      code: 'invalid_endpoint_id',
      message: 'endpointId 不能为空；请检查地址设置',
      actions: actionsOf('check_address'),
    });
  }
  const apiKey = options.apiKey.trim();
  if (apiKey.length === 0) {
    return failureDiscovery({
      revision,
      requestId,
      at,
      path: base.path,
      code: 'credential_missing',
      message: '未找到模型凭据；请重新输入 Key',
      actions: actionsOf('change_key'),
    });
  }
  const guard = options.credentialGuard;
  const manualProbeId = options.probeModelId?.trim();
  const probeManual = async (): Promise<ModelProbe | undefined> => {
    if (manualProbeId === undefined || manualProbeId.length === 0) return undefined;
    return probeWithApiKey(
      {
        ...options,
        modelId: manualProbeId,
        pricing: options.pricing ?? null,
      },
      signal,
    );
  };
  if (guard !== undefined && !guard.isCurrent()) {
    return failureDiscovery({
      revision,
      requestId,
      at,
      path: base.path,
      code: 'credential_stale',
      message: '模型凭据已失效；请重新输入 Key',
      actions: actionsOf('change_key'),
    });
  }

  const headers: Record<string, string> = {
    accept: 'application/json',
    authorization: `Bearer ${apiKey}`,
    'x-request-id': requestId,
  };
  const outcome = await fetchText({
    url: base.modelsUrl,
    method: 'GET',
    headers,
    signal,
    timeoutMs: options.timeoutMs ?? DISCOVERY_REQUEST_TIMEOUT_MS,
    maxBytes: options.maxResponseBytes ?? DISCOVERY_MAX_RESPONSE_BYTES,
    fetchImpl: options.fetchImpl ?? fetchModelEndpoint,
  });
  if (guard !== undefined && !guard.isCurrent()) {
    return failureDiscovery({
      revision,
      requestId,
      at,
      path: base.path,
      code: 'credential_stale',
      message: '模型凭据已失效；请重新输入 Key',
      actions: actionsOf('change_key'),
    });
  }
  if (!outcome.ok) {
    let failure = failureDiscovery({
      revision,
      requestId,
      at,
      path: base.path,
      code: outcome.code,
      message: outcome.message,
      actions: outcome.actions,
      ...(outcome.status === undefined ? {} : { httpStatus: outcome.status }),
    });
    if (outcome.code === 'models_not_supported') {
      const probe = await probeManual();
      if (probe !== undefined) {
        failure = {
          ...failure,
          probe,
          usable: probe.ok,
          catalogReadable: false,
          ...(manualProbeId === undefined ? {} : { requestedModelId: manualProbeId }),
        };
      }
    }
    if (options.recordPath !== undefined && options.recordPath.length > 0) {
      await writeDiscoveryRecord(options.recordPath, failure).catch(() => undefined);
    }
    return failure;
  }
  const parsed = parseJson(outcome.text);
  if (!parsed.ok) {
    const failure = failureDiscovery({
      revision,
      requestId,
      at,
      path: base.path,
      code: 'invalid_response',
      message: '端点返回了非 JSON 响应；请检查地址',
      actions: actionsOf('check_address'),
      httpStatus: outcome.status,
    });
    if (options.recordPath !== undefined && options.recordPath.length > 0) {
      await writeDiscoveryRecord(options.recordPath, failure).catch(() => undefined);
    }
    return failure;
  }
  const entries = parseModelEntries(
    parsed.value,
    at,
    options.excludeCredentialEcho === true ? options.apiKey.trim() : undefined,
  );
  if (!entries.ok) {
    const failure = failureDiscovery({
      revision,
      requestId,
      at,
      path: base.path,
      code: 'invalid_response',
      message: '端点模型列表格式不合法（需要 data[].id）；请检查地址',
      actions: actionsOf('check_address'),
      httpStatus: outcome.status,
    });
    if (options.recordPath !== undefined && options.recordPath.length > 0) {
      await writeDiscoveryRecord(options.recordPath, failure).catch(() => undefined);
    }
    return failure;
  }
  const required = options.requiredCapabilities ?? DEFAULT_REQUIRED_CAPABILITIES;
  if (entries.views.length === 0) {
    const empty: Discovery = {
      revision,
      status: 'empty',
      models: [],
      requestId,
      path: base.path,
      reasons: ['empty_model_list'],
      catalogReadable: true,
      usable: false,
      message: '端点没有返回模型；请检查地址或凭据',
      actions: actionsOf('check_address', 'change_key'),
      at,
      httpStatus: outcome.status,
      ...(manualProbeId === undefined ? {} : { requestedModelId: manualProbeId }),
    };
    if (options.recordPath !== undefined && options.recordPath.length > 0) {
      await writeDiscoveryRecord(options.recordPath, empty).catch(() => undefined);
    }
    return empty;
  }

  let views = entries.views;
  let recommendation = recommendModel(views, required);
  const probeId =
    options.probeModelId !== undefined && options.probeModelId.trim().length > 0
      ? options.probeModelId
      : options.probe === true
        ? recommendation.recommendedId
        : undefined;

  if (probeId !== undefined) {
    const existing = entryForView(views, probeId);
    if (existing === undefined) {
      const missing: Discovery = {
        ...failureDiscovery({
          revision,
          requestId,
          at,
          path: base.path,
          code: 'model_not_usable',
          message: '模型列表中没有该精确 ID；请重新选择',
          actions: actionsOf('check_address'),
          httpStatus: outcome.status,
        }),
        catalogReadable: true,
        models: views,
        requestedModelId: probeId,
        usable: false,
      };
      if (options.recordPath)
        await writeDiscoveryRecord(options.recordPath, missing).catch(() => undefined);
      return missing;
    }
    const pricing = existing.pricing.value ?? null;
    const probe = await probeWithApiKey(
      {
        ...options,
        modelId: probeId,
        pricing,
      },
      signal,
    );
    if (guard !== undefined && !guard.isCurrent()) {
      return failureDiscovery({
        revision,
        requestId,
        at,
        path: base.path,
        code: 'credential_stale',
        message: '模型凭据已失效；请重新输入 Key',
        actions: actionsOf('change_key'),
      });
    }
    views = views.map((view) =>
      view.id === probeId ? updateViewWithProbe(view, probe, at) : view,
    );
    recommendation = recommendModel(views, required);
    if (!probe.ok) {
      const failed: Discovery = {
        revision,
        status: 'failed',
        models: views,
        errorCode: probe.errorCode ?? 'probe_rejected',
        message: probe.message ?? `模型 ${probeId} 不可用；请重试、检查地址或更换 Key`,
        actions: probe.actions ?? actionsOf('retry', 'check_address', 'change_key'),
        requestId,
        path: base.path,
        reasons: [...recommendation.reasons, `probe_failed:${probeId}`],
        catalogReadable: true,
        usable: false,
        probe,
        requestedModelId: probeId,
        at,
        httpStatus: outcome.status,
      };
      if (options.recordPath !== undefined && options.recordPath.length > 0) {
        await writeDiscoveryRecord(options.recordPath, failed).catch(() => undefined);
      }
      return failed;
    }
    const result: Discovery = {
      revision,
      status: 'ok',
      models: views,
      ...(recommendation.recommendedId === undefined
        ? {}
        : { recommendedId: recommendation.recommendedId }),
      requestId,
      path: base.path,
      reasons: [...recommendation.reasons, `probe_verified:${probeId}`],
      catalogReadable: true,
      usable: true,
      probe,
      requestedModelId: probeId,
      at,
      httpStatus: outcome.status,
    };
    if (options.recordPath !== undefined && options.recordPath.length > 0) {
      await writeDiscoveryRecord(options.recordPath, result).catch(() => undefined);
    }
    return result;
  }

  if (recommendation.recommendedId === undefined) {
    const failed: Discovery = {
      revision,
      status: 'failed',
      models: views,
      errorCode: 'no_compatible_model',
      message: '没有满足所需能力的模型；请检查端点或手动输入精确模型 ID 探测',
      actions: actionsOf('check_address', 'retry'),
      requestId,
      path: base.path,
      reasons: recommendation.reasons,
      catalogReadable: true,
      usable: false,
      at,
      httpStatus: outcome.status,
    };
    if (options.recordPath !== undefined && options.recordPath.length > 0) {
      await writeDiscoveryRecord(options.recordPath, failed).catch(() => undefined);
    }
    return failed;
  }

  const result: Discovery = {
    revision,
    status: 'ok',
    models: views,
    recommendedId: recommendation.recommendedId,
    requestId,
    path: base.path,
    reasons: recommendation.reasons,
    catalogReadable: true,
    at,
    httpStatus: outcome.status,
  };
  if (options.recordPath !== undefined && options.recordPath.length > 0) {
    await writeDiscoveryRecord(options.recordPath, result).catch(() => undefined);
  }
  return result;
}

export async function discoverModels(
  input: DiscoverModelsInput,
  signal: AbortSignal,
): Promise<Discovery> {
  const clock = input.clock ?? { now: () => Date.now() };
  const at = isoAt(clock);
  const requestId = randomUUID();
  const revision = input.revision;
  if (!Number.isInteger(revision) || revision < 0) {
    return failureDiscovery({
      revision,
      requestId,
      at,
      path: '',
      code: 'invalid_revision',
      message: '配置版本 revision 必须是非负整数；请重试',
      actions: actionsOf('retry'),
    });
  }
  const base = checkDiscoveryBaseUrl(input.baseUrl);
  if (!base.ok) {
    return failureDiscovery({
      revision,
      requestId,
      at,
      path: '',
      code: base.code,
      message: base.message,
      actions: base.actions,
    });
  }
  const endpointId = input.endpointId.trim();
  if (endpointId.length === 0) {
    return failureDiscovery({
      revision,
      requestId,
      at,
      path: base.path,
      code: 'invalid_endpoint_id',
      message: 'endpointId 不能为空；请检查地址设置',
      actions: actionsOf('check_address'),
    });
  }
  const stage = input.stage ?? modelCredentialStage;
  const senderId = input.senderId ?? input.windowId;
  const diagnosis = stage.diagnose(input.credentialId, {
    baseUrl: base.normalized,
    endpointId,
    ...(senderId === undefined ? {} : { senderId }),
    revision,
  });
  if (!diagnosis.ok) {
    return credentialFailure({
      revision,
      requestId,
      at,
      path: base.path,
      reason: diagnosis.reason,
    });
  }
  return discoverWithApiKey(
    {
      baseUrl: input.baseUrl,
      endpointId,
      apiKey: diagnosis.secret,
      excludeCredentialEcho: true,
      revision,
      ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
      ...(input.maxResponseBytes === undefined ? {} : { maxResponseBytes: input.maxResponseBytes }),
      ...(input.requiredCapabilities === undefined
        ? {}
        : { requiredCapabilities: input.requiredCapabilities }),
      ...(input.probeModelId === undefined ? {} : { probeModelId: input.probeModelId }),
      ...(input.probe === undefined ? {} : { probe: input.probe }),
      ...(input.recordPath === undefined ? {} : { recordPath: input.recordPath }),
      ...(input.clock === undefined ? {} : { clock: input.clock }),
      ...(input.fetchImpl === undefined ? {} : { fetchImpl: input.fetchImpl }),
      credentialGuard: { isCurrent: () => stage.isCurrent(input.credentialId, diagnosis.token) },
    },
    signal,
  );
}

export async function probeModel(input: ProbeModelInput, signal: AbortSignal): Promise<ModelProbe> {
  const clock = input.clock ?? { now: () => Date.now() };
  const at = isoAt(clock);
  const requestId = randomUUID();
  const required = input.requiredCapabilities ?? DEFAULT_REQUIRED_CAPABILITIES;
  const costEstimate = estimateProbeCost(required, null);
  const base = checkDiscoveryBaseUrl(input.baseUrl);
  if (!base.ok) {
    return probeFailure({
      modelId: input.modelId,
      requestId,
      at,
      latencyMs: 0,
      costEstimate,
      code: base.code,
      message: base.message,
      actions: base.actions,
    });
  }
  const endpointId = input.endpointId.trim();
  if (endpointId.length === 0) {
    return probeFailure({
      modelId: input.modelId,
      requestId,
      at,
      latencyMs: 0,
      costEstimate,
      code: 'invalid_endpoint_id',
      message: 'endpointId 不能为空；请检查地址设置',
      actions: actionsOf('check_address'),
    });
  }
  const stage = input.stage ?? modelCredentialStage;
  const senderId = input.senderId ?? input.windowId;
  const diagnosis = stage.diagnose(input.credentialId, {
    baseUrl: base.normalized,
    endpointId,
    ...(senderId === undefined ? {} : { senderId }),
    revision: input.revision,
  });
  if (!diagnosis.ok) {
    return probeFailure({
      modelId: input.modelId,
      requestId,
      at,
      latencyMs: 0,
      costEstimate,
      code:
        diagnosis.reason === 'missing'
          ? 'credential_missing'
          : diagnosis.reason === 'expired'
            ? 'credential_expired'
            : 'credential_scope_mismatch',
      message:
        diagnosis.reason === 'missing'
          ? '未找到模型凭据；请重新输入 Key'
          : diagnosis.reason === 'expired'
            ? '模型凭据句柄已过期；请重新输入 Key'
            : '模型凭据与当前地址、窗口或配置版本不匹配；请重新输入 Key',
      actions: actionsOf('change_key', 'check_address'),
    });
  }
  return probeWithApiKey(
    {
      baseUrl: input.baseUrl,
      endpointId,
      apiKey: diagnosis.secret,
      revision: input.revision,
      modelId: input.modelId,
      ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
      ...(input.maxResponseBytes === undefined ? {} : { maxResponseBytes: input.maxResponseBytes }),
      ...(input.requiredCapabilities === undefined
        ? {}
        : { requiredCapabilities: input.requiredCapabilities }),
      ...(input.clock === undefined ? {} : { clock: input.clock }),
      ...(input.fetchImpl === undefined ? {} : { fetchImpl: input.fetchImpl }),
      credentialGuard: { isCurrent: () => stage.isCurrent(input.credentialId, diagnosis.token) },
    },
    signal,
  );
}
