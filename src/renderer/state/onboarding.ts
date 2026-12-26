import type {
  DiscoveryErrorCode,
  ModelDiscoverResponse,
  RuntimeConfigGetResponse,
} from '../../contracts/ipc.js';
import { T } from '../i18n/zh-CN.js';
import { checkModelBaseUrl, DEEPSEEK_BASE_URL } from './runtime-config.js';

export const ONBOARDING_COMPLETE_KEY = 'capyagent.onboarding.complete';

/**
 * Runtime reads only the new key. The 0.1.x `lingyi.onboarding.complete`
 * marker is converted once by `migrate-data` during import, never on every
 * renderer read.
 */
export function readOnboardingComplete(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(ONBOARDING_COMPLETE_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeOnboardingComplete(complete: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    if (complete) window.localStorage.setItem(ONBOARDING_COMPLETE_KEY, '1');
    else window.localStorage.removeItem(ONBOARDING_COMPLETE_KEY);
  } catch {
    // 存储被禁用时退回当前会话状态，不阻止用户继续操作。
  }
}

export type ModelProviderScope = { readonly baseUrl: string; readonly revision: number };

export type SetupFailure = { readonly ok: false; readonly message: string; readonly stale?: true };
export type SetupResult = { readonly ok: true } | SetupFailure;
export type ModelReadResult =
  | { readonly ok: true; readonly data: ModelDiscoverResponse }
  | SetupFailure;

export type ModelCatalog = {
  readonly scope: ModelProviderScope;
  readonly result?: ModelReadResult;
};

export type ModelProbeCheck = {
  readonly scope: ModelProviderScope;
  readonly modelId: string;
  readonly result?: { readonly ok: true; readonly costUsd: number | null } | SetupFailure;
};

const discoveryErrors: Partial<Record<DiscoveryErrorCode, string>> = T.discovery.errors;

export function discoveryErrorLabel(
  code: DiscoveryErrorCode | undefined,
  fallback: string,
): string {
  return code === undefined ? fallback : (discoveryErrors[code] ?? fallback);
}

/** A saved credential can only be reused at its own provider address. */
export function savedModelScope(
  runtime: RuntimeConfigGetResponse | undefined,
): ModelProviderScope | undefined {
  if (runtime?.modelSettings == null) return undefined;
  const { hasKey, envDetected, secretsDetected } = runtime.credential;
  if (!(hasKey ?? (envDetected || secretsDetected))) return undefined;
  const base = checkModelBaseUrl(runtime.modelSettings.baseUrl ?? DEEPSEEK_BASE_URL);
  if (!base.ok) return undefined;
  return { baseUrl: base.normalized, revision: runtime.modelRevision ?? 0 };
}

export function sameModelScope(
  a: ModelProviderScope | undefined,
  b: ModelProviderScope | undefined,
): boolean {
  return a !== undefined && b !== undefined && a.baseUrl === b.baseUrl && a.revision === b.revision;
}
