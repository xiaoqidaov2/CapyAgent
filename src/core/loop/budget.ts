import type {
  ModelAttemptCost,
  ModelAttemptTokenUsage,
  UsageInputRelation,
} from '../../contracts/model.js';

export type { UsageInputRelation };

/**
 * Raw token counters reported by an adapter for one provider attempt.
 *
 * Verified relationship between a provider's input/prompt token count and its
 * prompt-cache counters:
 *
 * - `exclusive`: `inputTokens` is fresh input; cache reads/writes are separate.
 * - `inclusive`: `inputTokens` already contains cache reads and writes.
 *
 * Any other value (including absent) is treated as unknown overlap: the call is
 * not billed as a guessed total.
 */
export type AttemptTokenUsage = ModelAttemptTokenUsage;

export type TokenAccounting =
  | {
      status: 'known';
      uncachedInputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      outputTokens: number;
      totalTokens: number;
    }
  | { status: 'unknown'; reason: string };

/** Monetary fields reported for one attempt; only provider/pricing amounts are bills. */
export type AttemptCost = ModelAttemptCost;

export type CostAccounting =
  | { status: 'known'; amountUsd: number }
  | { status: 'unknown'; reason: string };

/**
 * Convert provider token counters to the mutually exclusive accounting buckets
 * `uncachedInput + cacheRead + cacheWrite + output`. Missing counts, unknown
 * overlap or impossible (negative residual) values are reported as unknown
 * instead of being estimated or clamped.
 */
export function accountAttemptTokens(raw: AttemptTokenUsage | null | undefined): TokenAccounting {
  if (raw === null || raw === undefined) return { status: 'unknown', reason: 'usage_missing' };
  const input =
    typeof raw.inputTokens === 'number' &&
    Number.isSafeInteger(raw.inputTokens) &&
    raw.inputTokens >= 0
      ? raw.inputTokens
      : undefined;
  const output =
    typeof raw.outputTokens === 'number' &&
    Number.isSafeInteger(raw.outputTokens) &&
    raw.outputTokens >= 0
      ? raw.outputTokens
      : undefined;
  if (input === undefined || output === undefined) {
    return { status: 'unknown', reason: 'input_or_output_missing_or_invalid' };
  }
  const cacheRead =
    raw.cacheReadTokens === undefined || raw.cacheReadTokens === null
      ? 0
      : typeof raw.cacheReadTokens === 'number' &&
          Number.isSafeInteger(raw.cacheReadTokens) &&
          raw.cacheReadTokens >= 0
        ? raw.cacheReadTokens
        : undefined;
  const cacheWrite =
    raw.cacheWriteTokens === undefined || raw.cacheWriteTokens === null
      ? 0
      : typeof raw.cacheWriteTokens === 'number' &&
          Number.isSafeInteger(raw.cacheWriteTokens) &&
          raw.cacheWriteTokens >= 0
        ? raw.cacheWriteTokens
        : undefined;
  if (cacheRead === undefined || cacheWrite === undefined) {
    return { status: 'unknown', reason: 'cache_count_invalid' };
  }
  if (raw.inputRelation !== 'exclusive' && raw.inputRelation !== 'inclusive') {
    return { status: 'unknown', reason: 'cache_overlap_unknown' };
  }
  const relation: UsageInputRelation = raw.inputRelation;
  const uncachedInput = relation === 'exclusive' ? input : input - cacheRead - cacheWrite;
  if (uncachedInput < 0) return { status: 'unknown', reason: 'cache_exceeds_input' };
  return {
    status: 'known',
    uncachedInputTokens: uncachedInput,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    outputTokens: output,
    totalTokens: uncachedInput + cacheRead + cacheWrite + output,
  };
}

/** Account a reported cost; non-USD currency, estimates and bad amounts stay unknown. */
export function accountAttemptCost(cost: AttemptCost | null | undefined): CostAccounting {
  if (cost === null || cost === undefined) return { status: 'unknown', reason: 'cost_missing' };
  if (cost.currency !== 'USD') return { status: 'unknown', reason: 'currency_unsupported' };
  if (cost.source !== 'provider' && cost.source !== 'pricing') {
    return { status: 'unknown', reason: 'cost_source_not_billable' };
  }
  if (typeof cost.amount !== 'number' || !Number.isFinite(cost.amount) || cost.amount < 0) {
    return { status: 'unknown', reason: 'cost_amount_invalid' };
  }
  return { status: 'known', amountUsd: cost.amount };
}
