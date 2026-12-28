/**
 * Deterministic token estimates shared by the context assembler and the model
 * adapter (Issue #47).
 *
 * Text: ASCII ≈ 4 chars/token, non-ASCII ≈ 1 token/char. Images: a lookup table
 * of common frame sizes, derived from the 512-pixel tiling rule
 * (85 + 170 × ceil(width/512) × ceil(height/512)). A size outside the table
 * falls back to the same rule. Estimates are conservative by design; the model
 * adapter calibrates them against provider usage.
 */

const ASCII_CHARS_PER_TOKEN = 4;

/** Image-token lookup for the frame sizes the device layer actually captures. */
const IMAGE_TOKEN_TABLE: Readonly<Record<string, number>> = {
  '512x512': 255,
  '768x768': 425,
  '1024x1024': 765,
  '1280x720': 1105,
  '1366x768': 1105,
  '1600x900': 1445,
  '1920x1080': 2125,
  '2560x1440': 3405,
  '3840x2160': 6805,
};

const TILE_PX = 512;
const IMAGE_BASE_TOKENS = 85;
const IMAGE_TOKENS_PER_TILE = 170;

export function estimateTextTokens(text: string): number {
  let units = 0;
  for (const char of text) {
    units += (char.codePointAt(0) ?? 0) > 0x7f ? 1 : 1 / ASCII_CHARS_PER_TOKEN;
  }
  return Math.ceil(units);
}

/**
 * Estimated vision tokens for one image of `width`×`height` pixels. The table
 * holds the common screen sizes; anything else uses the tiling rule.
 */
export function estimateImageTokens(width: number, height: number): number {
  if (width <= 0 || height <= 0) return 0;
  const exact = IMAGE_TOKEN_TABLE[`${width}x${height}`];
  if (exact !== undefined) return exact;
  const tiles = Math.ceil(width / TILE_PX) * Math.ceil(height / TILE_PX);
  return IMAGE_BASE_TOKENS + IMAGE_TOKENS_PER_TILE * tiles;
}

/**
 * T09 conservative limit policy (shared by the model adapter and context
 * assembler so both layers fit against the same guard).
 *
 * An endpoint may expose only a model id.  In that case the product must say
 * "上下文未知" and may only trial-fit against a local conservative guard, never
 * a vendor template (1M/64k) or a guessed vision capability.
 */
export const CONSERVATIVE_CONTEXT_WINDOW_TOKENS = 8192;
export const CONSERVATIVE_MAX_OUTPUT_TOKENS = 1024;
export const CONTEXT_SAFETY_MARGIN_RATIO = 0.1;
export const CONSERVATIVE_LIMIT_NOTICE = '本地上限，非服务承诺';

export type ModelLimitSource = 'reported' | 'measured' | 'configured' | 'unknown' | 'conservative';

export type ModelLimitInput = {
  readonly contextWindowTokens?: number | null | undefined;
  readonly maxOutputTokens?: number | null | undefined;
  readonly contextWindowSource?: ModelLimitSource | undefined;
  readonly maxOutputSource?: ModelLimitSource | undefined;
};

export type EffectiveModelLimits = {
  readonly contextWindowTokens: number;
  readonly maxOutputTokens: number;
  readonly contextWindowSource:
    | Exclude<ModelLimitSource, 'unknown' | 'conservative'>
    | 'conservative';
  readonly maxOutputSource: Exclude<ModelLimitSource, 'unknown' | 'conservative'> | 'conservative';
  readonly conservative: boolean;
  /** Present when either limit is a local conservative guard. */
  readonly notice?: string;
};

function positiveLimit(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return Math.max(1, Math.floor(value));
}

function resolveLimit(
  value: number | null | undefined,
  source: ModelLimitSource | undefined,
  conservative: number,
): {
  value: number;
  source: Exclude<ModelLimitSource, 'unknown' | 'conservative'> | 'conservative';
  known: boolean;
} {
  const known = source === 'unknown' || source === 'conservative' ? null : positiveLimit(value);
  if (known !== null) {
    return {
      value: known,
      source:
        source === 'reported' || source === 'measured' || source === 'configured'
          ? source
          : 'configured',
      known: true,
    };
  }
  return { value: conservative, source: 'conservative', known: false };
}

/**
 * Resolve the limits used for local fitting.  A known smaller limit always
 * wins; an unknown limit becomes the local conservative guard and carries the
 * "local limit, not a service commitment" notice.
 */
export function resolveEffectiveModelLimits(input: ModelLimitInput = {}): EffectiveModelLimits {
  const context = resolveLimit(
    input.contextWindowTokens,
    input.contextWindowSource,
    CONSERVATIVE_CONTEXT_WINDOW_TOKENS,
  );
  const output = resolveLimit(
    input.maxOutputTokens,
    input.maxOutputSource,
    CONSERVATIVE_MAX_OUTPUT_TOKENS,
  );
  // Output can never exceed the context window we fit against.
  const maxOutputTokens = Math.min(output.value, context.value);
  const conservative = !context.known || !output.known;
  return {
    contextWindowTokens: context.value,
    maxOutputTokens,
    contextWindowSource: context.source,
    maxOutputSource: output.source,
    conservative,
    ...(conservative ? { notice: CONSERVATIVE_LIMIT_NOTICE } : {}),
  };
}

export type UsableContextBudgetInput = ModelLimitInput & {
  /** Actual system prompt tokens; deducted before layer shares. */
  readonly systemPromptTokens?: number | undefined;
  /** Tool schema tokens; deducted before layer shares. */
  readonly toolSchemaTokens?: number | undefined;
  /** Override the 10% safety margin only for explicit policy tests. */
  readonly safetyMarginRatio?: number | undefined;
  /** Explicit margin tokens override (legacy budget field). */
  readonly reserveTokens?: number | undefined;
};

export type UsableContextBudget = {
  readonly contextWindowTokens: number;
  readonly maxOutputTokens: number;
  readonly contextWindowSource: EffectiveModelLimits['contextWindowSource'];
  readonly maxOutputSource: EffectiveModelLimits['maxOutputSource'];
  readonly conservative: boolean;
  readonly notice?: string;
  readonly systemPromptTokens: number;
  readonly toolSchemaTokens: number;
  readonly outputReserveTokens: number;
  readonly safetyMarginTokens: number;
  /** Tokens left for the layered decision package. */
  readonly availableTokens: number;
};

function nonNegativeTokens(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.ceil(value);
}

/** Deduct the real fixed system/tools cost, output reserve and 10% safety margin. */
export function computeUsableContextBudget(
  input: UsableContextBudgetInput = {},
): UsableContextBudget {
  const limits = resolveEffectiveModelLimits(input);
  const systemPromptTokens = nonNegativeTokens(input.systemPromptTokens);
  const toolSchemaTokens = nonNegativeTokens(input.toolSchemaTokens);
  const ratio =
    typeof input.safetyMarginRatio === 'number' &&
    Number.isFinite(input.safetyMarginRatio) &&
    input.safetyMarginRatio >= 0
      ? input.safetyMarginRatio
      : CONTEXT_SAFETY_MARGIN_RATIO;
  const safetyMarginTokens =
    input.reserveTokens !== undefined && Number.isFinite(input.reserveTokens)
      ? nonNegativeTokens(input.reserveTokens)
      : Math.ceil(limits.contextWindowTokens * ratio);
  const availableTokens = Math.max(
    0,
    limits.contextWindowTokens -
      systemPromptTokens -
      toolSchemaTokens -
      limits.maxOutputTokens -
      safetyMarginTokens,
  );
  return {
    contextWindowTokens: limits.contextWindowTokens,
    maxOutputTokens: limits.maxOutputTokens,
    contextWindowSource: limits.contextWindowSource,
    maxOutputSource: limits.maxOutputSource,
    conservative: limits.conservative,
    ...(limits.notice === undefined ? {} : { notice: limits.notice }),
    systemPromptTokens,
    toolSchemaTokens,
    outputReserveTokens: limits.maxOutputTokens,
    safetyMarginTokens,
    availableTokens,
  };
}

/** Absolute relative error of one estimate against a known provider usage. */
export function relativeUsageError(
  estimatedTokens: number,
  actualInputTokens: number | null | undefined,
): number | undefined {
  if (
    typeof actualInputTokens !== 'number' ||
    !Number.isFinite(actualInputTokens) ||
    actualInputTokens <= 0 ||
    !Number.isFinite(estimatedTokens) ||
    estimatedTokens < 0
  ) {
    return undefined;
  }
  return Math.abs(estimatedTokens - actualInputTokens) / actualInputTokens;
}

/** Nearest-rank P95 of absolute relative errors over known samples. */
export function p95RelativeUsageError(
  samples: readonly {
    estimatedTokens: number;
    actualInputTokens: number | null | undefined;
  }[],
): number | undefined {
  const errors = samples
    .map((sample) => relativeUsageError(sample.estimatedTokens, sample.actualInputTokens))
    .filter((value): value is number => value !== undefined)
    .sort((left, right) => left - right);
  if (errors.length === 0) return undefined;
  const rank = Math.ceil(errors.length * 0.95);
  return errors[Math.min(errors.length - 1, Math.max(0, rank - 1))];
}
