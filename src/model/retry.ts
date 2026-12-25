import type { ErrorCode } from '../contracts/errors.js';
import { CapyAgentError, ERROR } from '../contracts/errors.js';

/**
 * Network retry policy for one model call (Issue #47).
 *
 * 429/5xx/network failures retry with exponential backoff plus jitter; a
 * server `Retry-After` wins over the computed delay. 401/403, other 4xx and
 * local aborts never retry. The sleep is abortable so a run cancel is immediate.
 */

export type RetryPolicy = {
  /** Retries after the first attempt. */
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** Multiplier for the random part of the delay (0..1). */
  jitterRatio: number;
  /** A server-requested delay above this fails instead of sleeping. */
  maxRetryAfterMs: number;
  random: () => number;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
};

export type ProviderFailure = {
  code: ErrorCode;
  message: string;
  retryable: boolean;
  retryAfterMs?: number;
};

const NETWORK_CODES: Readonly<Record<string, true>> = {
  ECONNRESET: true,
  ECONNREFUSED: true,
  ECONNABORTED: true,
  ETIMEDOUT: true,
  ENOTFOUND: true,
  EAI_AGAIN: true,
  EPIPE: true,
  UND_ERR_CONNECT_TIMEOUT: true,
  UND_ERR_SOCKET: true,
};

function createAbortError(): Error {
  const error = new Error('Request aborted');
  error.name = 'AbortError';
  return error;
}

export function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  if (signal.aborted) {
    reject(createAbortError());
    return promise;
  }
  const onAbort = (): void => {
    clearTimeout(timer);
    reject(createAbortError());
  };
  const timer = setTimeout(
    () => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    },
    Math.max(0, ms),
  );
  signal.addEventListener('abort', onAbort, { once: true });
  return promise;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxRetries: 2,
  baseDelayMs: 500,
  maxDelayMs: 8_000,
  jitterRatio: 0.25,
  maxRetryAfterMs: 60_000,
  random: Math.random,
  sleep: sleepAbortable,
};

function statusOf(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  if ('status' in error && typeof error.status === 'number') return error.status;
  if ('response' in error && typeof error.response === 'object' && error.response !== null) {
    const response = error.response;
    if ('status' in response && typeof response.status === 'number') return response.status;
  }
  return undefined;
}

function headerOf(error: unknown, name: string): string | undefined {
  if (typeof error !== 'object' || error === null || !('headers' in error)) return undefined;
  const headers = error.headers;
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  if (typeof headers === 'object' && headers !== null) {
    // Headers-typed objects and plain records both arrive from SDK adapters; a
    // named local keeps the unchecked boundary explicit.
    const record: Record<string, unknown> = headers as Record<string, unknown>;
    const direct = record[name] ?? record[name.toLowerCase()];
    if (typeof direct === 'string') return direct;
  }
  return undefined;
}

function retryAfterMsOf(error: unknown): number | undefined {
  const afterMs = headerOf(error, 'retry-after-ms');
  if (afterMs !== undefined) {
    const parsed = Number.parseFloat(afterMs);
    if (Number.isFinite(parsed)) return Math.max(0, parsed);
  }
  const after = headerOf(error, 'retry-after');
  if (after === undefined) return undefined;
  const seconds = Number.parseFloat(after);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(after);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return undefined;
}

function isNetworkError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  if ('code' in error && typeof error.code === 'string' && NETWORK_CODES[error.code] === true) {
    return true;
  }
  const name = error instanceof Error ? error.name : '';
  const message = error instanceof Error ? error.message : '';
  if (name === 'APIConnectionError' || name === 'APIConnectionTimeoutError') return true;
  return /fetch failed|network error|socket hang up|connection reset/i.test(message);
}

/**
 * Map a provider/SDK error to the contract error. Status wins over message;
 * the message regex stays as a fallback for adapters that drop the status.
 */
export function classifyProviderFailure(error: unknown): ProviderFailure {
  if (error instanceof CapyAgentError) {
    return { code: error.code, message: error.message, retryable: error.retryable };
  }
  const message = error instanceof Error ? error.message : String(error);
  const status = statusOf(error);
  const retryAfterMs = retryAfterMsOf(error);

  if (status === 401 || status === 403) {
    return { code: ERROR.MODEL_AUTH_FAILED, message, retryable: false };
  }
  if (
    status === 429 ||
    status === 408 ||
    status === 409 ||
    (status !== undefined && status >= 500)
  ) {
    return {
      code: ERROR.MODEL_REQUEST_FAILED,
      message,
      retryable: true,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    };
  }
  if (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429) {
    return { code: ERROR.MODEL_REQUEST_FAILED, message, retryable: false };
  }
  if (/401|403|unauthori[sz]ed|invalid.*key/i.test(message)) {
    return { code: ERROR.MODEL_AUTH_FAILED, message, retryable: false };
  }
  if (isNetworkError(error)) {
    return { code: ERROR.MODEL_REQUEST_FAILED, message, retryable: true };
  }
  return { code: ERROR.MODEL_REQUEST_FAILED, message, retryable: false };
}

/**
 * Delay before the next attempt, or `undefined` when the server asked for a
 * wait longer than the policy allows (fail rather than block the run).
 */
export function retryDelayMs(
  failure: ProviderFailure,
  attempt: number,
  policy: RetryPolicy,
): number | undefined {
  if (failure.retryAfterMs !== undefined) {
    if (failure.retryAfterMs > policy.maxRetryAfterMs) return undefined;
    return failure.retryAfterMs;
  }
  const exponential = Math.min(policy.baseDelayMs * 2 ** attempt, policy.maxDelayMs);
  return Math.round(exponential * (1 + policy.random() * policy.jitterRatio));
}
