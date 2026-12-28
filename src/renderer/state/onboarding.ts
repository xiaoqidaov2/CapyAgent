import type {
  CredentialStatus,
  DiscoveryErrorCode,
  ModelChoiceView,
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

// model:stage persists the credential but can leave an older provider's pin on disk.
// Only remember the unfinished revision, never a Key, endpoint or model name.
const pendingKey = 'capyagent.onboarding.pendingRevision';

export function isPendingModelRevision(revision: number): boolean {
  try {
    return window.localStorage.getItem(pendingKey) === String(revision);
  } catch {
    return false;
  }
}

export function setPendingModelRevision(revision: number | undefined): void {
  try {
    if (revision === undefined) window.localStorage.removeItem(pendingKey);
    else window.localStorage.setItem(pendingKey, String(revision));
  } catch {
    // When storage is disabled, stagedModelScope still protects this window.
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
  readonly result?:
    | { readonly ok: true; readonly costUsd: number | null; readonly model: ModelChoiceView }
    | SetupFailure;
};

const discoveryErrors: Partial<Record<DiscoveryErrorCode, string>> = T.discovery.errors;

export function discoveryErrorLabel(
  code: DiscoveryErrorCode | undefined,
  fallback: string,
): string {
  return code === undefined ? fallback : (discoveryErrors[code] ?? fallback);
}

export function modelCredentialSource(credential: CredentialStatus | undefined) {
  if (!credential || credential.hasKey === false) return 'none';
  if (credential.credentialSource !== undefined) return credential.credentialSource;
  if (credential.envDetected) return 'session-env';
  return credential.hasKey || credential.secretsDetected ? 'vault' : 'none';
}

/** A saved credential can only be reused at its own provider address. */
export function savedModelScope(
  runtime: RuntimeConfigGetResponse | undefined,
): ModelProviderScope | undefined {
  if (runtime?.modelSettings == null) return undefined;
  if (modelCredentialSource(runtime.credential) === 'none') return undefined;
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
