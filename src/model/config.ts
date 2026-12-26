import process from 'node:process';
import { EndpointUrlError, normalizeEndpointUrl } from '../contracts/endpoint.js';
import type { RequiredModelCapabilities } from './discovery.js';

/**
 * 模型端点配置（TRD §4.10A、§5.7）。
 *
 * 三条硬约束：
 *   1. 配置标识（`endpointId`/`modelId`/`credentialRef`）永远不进事件、Trace 或日志（TRD §3.11）。
 *   2. 密钥只在主进程适配层读取，不进任何返回值；本模块不再自动遍历 `.secrets/` 或
 *      任意 key 文件，也不把全局 Key 回退到新地址。
 *   3. 端点只接 OpenAI 兼容 API；不得在业务代码里出现厂商名。
 *
 * 密钥来源（按优先级）：
 *   - 调用方显式传入的 `apiKey`（通常来自 ConfigAuthority 的只读快照或 CLI 显式参数）；
 *   - `CAPYAGENT_SESSION_API_KEY` 与 `CAPYAGENT_SESSION_BASE_URL` 必须配对；
 *     兼容的 `CAPYAGENT_API_KEY` 必须与 `CAPYAGENT_BASE_URL` 配对。地址不匹配时绝不使用（RF1）。
 */

export type ModelCredentialSource = 'vault' | 'session-env' | 'explicit' | 'none';

export type ModelConfig = {
  /** 端点基址，例如 `https://api.deepseek.com`。 */
  readonly baseUrl: string;
  /** 配置标识；用于 profile，不会是密钥。 */
  readonly endpointId: string;
  /** 选中的模型 id；`auto` 表示从列表里按偏好挑。 */
  readonly modelId: string;
  /** 密钥引用（不是密钥本身）；用于 profile。 */
  readonly credentialRef: string;
  /** 实际密钥值。只在适配层内部使用。 */
  readonly apiKey: string;
  /** 凭据来源；仅用于状态/诊断，不含密钥。 */
  readonly credentialSource: ModelCredentialSource;
  /** 能力覆盖：只有显式配置时才用作已知值；未知能力不套用厂商模板。 */
  readonly contextWindowTokens?: number;
  readonly maxOutputTokens?: number;
  readonly imageInput?: boolean;
  /** 选择模式；`pinned` 时 `modelId` 不得静默替换。 */
  readonly selection?: 'auto' | 'pinned';
  readonly requestTimeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly requiredCapabilities?: RequiredModelCapabilities;
  /** 可选：把真实发现摘要写入脱敏 discovery.json。 */
  readonly discoveryRecordPath?: string;
  /** 配置版本；用于凭据/发现结果隔离（RF1）。 */
  readonly revision?: number;
  /** T03 RunConfig 等动态凭据来源：每次请求前重新校验撤销状态。 */
  readonly resolveApiKey?: () => Promise<string>;
};

export type SessionCredential = {
  readonly apiKey: string;
  readonly endpointId?: string;
  /** Canonical base URL to which this key is bound. */
  readonly baseUrl: string;
};

export const DEFAULT_BASE_URL = 'https://api.deepseek.com';
export const DEFAULT_ENDPOINT_ID = 'default';
export const DEFAULT_MODEL_ID = 'auto';

export const SESSION_API_KEY_ENV = 'CAPYAGENT_SESSION_API_KEY';
export const SESSION_ENDPOINT_ID_ENV = 'CAPYAGENT_SESSION_ENDPOINT_ID';
export const SESSION_BASE_URL_ENV = 'CAPYAGENT_SESSION_BASE_URL';

function cleanEnv(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** 解析绑定到明确地址的会话凭据；端点 ID 只能额外收紧绑定。 */
export function sessionCredentialFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): SessionCredential | undefined {
  const sessionKey = cleanEnv(env[SESSION_API_KEY_ENV]);
  const apiKey = sessionKey ?? cleanEnv(env.CAPYAGENT_API_KEY);
  if (apiKey === undefined) return undefined;
  const address = cleanEnv(
    sessionKey === undefined ? env.CAPYAGENT_BASE_URL : env[SESSION_BASE_URL_ENV],
  );
  if (address === undefined) return undefined;

  const endpointId = cleanEnv(env[SESSION_ENDPOINT_ID_ENV]);
  try {
    return {
      apiKey,
      baseUrl: normalizeEndpointUrl(address),
      ...(endpointId === undefined ? {} : { endpointId }),
    };
  } catch (error) {
    if (error instanceof EndpointUrlError) return undefined;
    throw error;
  }
}

export function sessionCredentialMatches(
  binding: SessionCredential,
  target: { readonly baseUrl: string; readonly endpointId: string },
): boolean {
  if (binding.apiKey.trim().length === 0) return false;
  if (binding.endpointId !== undefined && binding.endpointId !== target.endpointId) return false;
  try {
    return binding.baseUrl === normalizeEndpointUrl(target.baseUrl);
  } catch (error) {
    if (error instanceof EndpointUrlError) return false;
    throw error;
  }
}

/**
 * 读取模型配置。缺密钥时抛错，不返回一个「看起来能用」的空配置——
 * 让调用方在第一个请求前就知道配置不全，而不是等到 401。
 */
export function loadModelConfig(overrides: Partial<ModelConfig> = {}): ModelConfig {
  const baseUrl = normalizeEndpointUrl(
    overrides.baseUrl ??
      cleanEnv(process.env.CAPYAGENT_BASE_URL) ??
      cleanEnv(process.env.CAPYAGENT_SESSION_BASE_URL) ??
      DEFAULT_BASE_URL,
  );
  const endpointId = overrides.endpointId ?? DEFAULT_ENDPOINT_ID;
  const modelId = overrides.modelId ?? cleanEnv(process.env.CAPYAGENT_MODEL) ?? DEFAULT_MODEL_ID;

  let apiKey: string;
  let credentialSource: ModelCredentialSource;
  const explicitKey = cleanEnv(overrides.apiKey);
  if (explicitKey !== undefined) {
    apiKey = explicitKey;
    credentialSource = overrides.credentialSource ?? 'explicit';
  } else if (overrides.resolveApiKey !== undefined) {
    apiKey = '';
    credentialSource = overrides.credentialSource ?? 'vault';
  } else {
    const binding = sessionCredentialFromEnv();
    if (binding === undefined || !sessionCredentialMatches(binding, { baseUrl, endpointId })) {
      throw new Error(
        'no model API key: set CAPYAGENT_SESSION_API_KEY with a matching CAPYAGENT_SESSION_BASE_URL, or resolve the credential from ConfigAuthority',
      );
    }
    apiKey = binding.apiKey;
    credentialSource = 'session-env';
  }

  return {
    baseUrl,
    endpointId,
    modelId,
    credentialRef:
      overrides.credentialRef ?? (credentialSource === 'session-env' ? 'session-env' : 'explicit'),
    apiKey,
    credentialSource,
    ...(overrides.contextWindowTokens === undefined
      ? {}
      : { contextWindowTokens: overrides.contextWindowTokens }),
    ...(overrides.maxOutputTokens === undefined
      ? {}
      : { maxOutputTokens: overrides.maxOutputTokens }),
    ...(overrides.imageInput === undefined ? {} : { imageInput: overrides.imageInput }),
    ...(overrides.selection === undefined ? {} : { selection: overrides.selection }),
    ...(overrides.requestTimeoutMs === undefined
      ? {}
      : { requestTimeoutMs: overrides.requestTimeoutMs }),
    ...(overrides.maxResponseBytes === undefined
      ? {}
      : { maxResponseBytes: overrides.maxResponseBytes }),
    ...(overrides.requiredCapabilities === undefined
      ? {}
      : { requiredCapabilities: overrides.requiredCapabilities }),
    ...(overrides.discoveryRecordPath === undefined
      ? {}
      : { discoveryRecordPath: overrides.discoveryRecordPath }),
    ...(overrides.revision === undefined ? {} : { revision: overrides.revision }),
    ...(overrides.resolveApiKey === undefined ? {} : { resolveApiKey: overrides.resolveApiKey }),
  };
}

/**
 * T03 `ConfigAuthority.snapshot(rev)` / `RunConfig` 的结构适配器。
 * 动态 `resolveApiKey()` 每次调用都重新经过撤销/作用域检查；这里只提前验证一次，
 * 不缓存明文。
 */
export type ModelConfigSnapshot = {
  readonly endpoint: { readonly id: string; readonly baseUrl: string };
  readonly rev?: number;
  readonly revision?: number;
  readonly modelId: string;
  readonly selection: 'auto' | 'pinned';
  readonly limits: {
    readonly contextWindowTokens: number | null;
    readonly maxOutputTokens: number | null;
  };
  resolveApiKey(): Promise<string>;
};

export async function loadModelConfigFromSnapshot(
  snapshot: ModelConfigSnapshot,
): Promise<ModelConfig> {
  await snapshot.resolveApiKey();
  const revision = snapshot.rev ?? snapshot.revision;
  return loadModelConfig({
    baseUrl: snapshot.endpoint.baseUrl,
    endpointId: snapshot.endpoint.id,
    modelId: snapshot.selection === 'auto' ? 'auto' : snapshot.modelId,
    selection: snapshot.selection,
    credentialRef: 'config-authority',
    credentialSource: 'vault',
    resolveApiKey: () => snapshot.resolveApiKey(),
    ...(snapshot.limits.contextWindowTokens === null
      ? {}
      : { contextWindowTokens: snapshot.limits.contextWindowTokens }),
    ...(snapshot.limits.maxOutputTokens === null
      ? {}
      : { maxOutputTokens: snapshot.limits.maxOutputTokens }),
    ...(revision === undefined ? {} : { revision }),
  });
}
