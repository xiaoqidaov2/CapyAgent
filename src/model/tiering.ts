import type { Fact, ModelChoice, ModelChoiceView, ModelPricingFact } from './discovery.js';
import { type EffectiveModelLimits, resolveEffectiveModelLimits } from './tokens.js';

/**
 * T09 model tier selection.
 *
 * Auto policy defaults to a capable fast model on the same authorized endpoint.
 * Complex planning, explicit high-value work, or two evidence-backed
 * no-progress events escalate to the strong tier. Without an escalation trigger
 * the policy returns to fast, but after an escalation at least two decision rounds
 * are observed on strong first. Pinned selections never switch on failure, and
 * a high-risk task still requires explicit authorization regardless of tier.
 */

export const TIER_OBSERVATION_ROUNDS = 2;

export type ModelTier = 'fast' | 'strong';

type TierFacts = {
  readonly contextWindow?: Fact<number>;
  readonly maxOutputTokens?: Fact<number>;
  readonly imageInput?: Fact<boolean>;
  readonly tools?: Fact<boolean>;
  readonly pricing?: Fact<ModelPricingFact>;
  readonly reasoning?: Fact<boolean>;
};

export type TierCatalogEntry = {
  readonly id: string;
  readonly name?: string;
  readonly endpointId?: string;
  readonly tier?: ModelTier;
  readonly available?: boolean;
  readonly facts?: TierFacts;
  readonly contextWindow?: number | Fact<number> | null;
  readonly maxOutputTokens?: number | Fact<number> | null;
  readonly contextWindowTokens?: number | null;
  readonly imageInput?: boolean | Fact<boolean> | null;
  readonly tools?: boolean | Fact<boolean> | null;
  readonly pricing?: ModelPricingFact | Fact<ModelPricingFact> | null;
  readonly inputPerMTok?: number | null;
  readonly outputPerMTok?: number | null;
  readonly status?: 'candidate' | 'verified';
  readonly verification?: { readonly ok: boolean };
};

export type TierCatalog = {
  readonly endpointId?: string;
  readonly models: readonly (TierCatalogEntry | ModelChoice | ModelChoiceView)[];
  readonly fastModelId?: string;
  readonly strongModelId?: string;
};

export type TierTaskSignals = {
  readonly complexity?: 'simple' | 'standard' | 'complex';
  readonly planning?: boolean;
  readonly highValue?: boolean;
  readonly simpleSegment?: boolean;
  readonly highRisk?: boolean;
  readonly requiresImage?: boolean;
  readonly requiresTools?: boolean;
  readonly minContextWindow?: number;
  readonly estimatedInputTokens?: number;
  readonly expectedOutputTokens?: number;
  readonly noProgress?: {
    readonly evidencedCount?: number;
    readonly evidenceBacked?: boolean;
  };
  readonly noProgressEvidenceCount?: number;
  readonly evidenceBackedNoProgress?: boolean;
  /** Raw evidence records; only the count matters for the two-event rule. */
  readonly noProgressEvents?: readonly unknown[];
};

export type TierSelection = {
  readonly mode?: 'auto' | 'pinned';
  /** Alias for `mode` accepted from callers that name the policy field selection. */
  readonly selection?: 'auto' | 'pinned';
  readonly pinnedModelId?: string;
  readonly modelId?: string;
  readonly authorizedEndpointId?: string;
  readonly lastTier?: ModelTier;
  readonly roundsSinceUpgrade?: number;
};

export type TierRecompute = {
  readonly modelId: string;
  readonly contextWindowTokens: number;
  readonly maxOutputTokens: number;
  readonly contextWindowSource: EffectiveModelLimits['contextWindowSource'];
  readonly maxOutputSource: EffectiveModelLimits['maxOutputSource'];
  readonly conservative: boolean;
  readonly notice?: string;
  readonly estimatedInputTokens: number;
  readonly expectedOutputTokens: number;
  readonly estimatedCostUsd: number | null;
};

export type TierChoice = {
  /** Undefined means stop: no model on the authorized endpoint fits the task. */
  readonly modelId: string | undefined;
  readonly reason: string;
  readonly reasons: readonly string[];
  readonly tier: ModelTier | undefined;
  readonly escalated: boolean;
  readonly downgraded: boolean;
  readonly fallback: boolean;
  readonly requiresAuthorization: boolean;
  readonly observationRoundsRemaining: number;
  readonly recomputed: TierRecompute | undefined;
  readonly nextSelection: TierSelection;
  readonly catalogEndpointId: string | undefined;
};

function isFact<T>(value: unknown): value is Fact<T> {
  return typeof value === 'object' && value !== null && 'value' in value && 'source' in value;
}

function positiveNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function knownLimit(
  fact: Fact<number> | undefined,
  flat: unknown,
): { value: number | null; source: 'reported' | 'measured' | 'configured' | 'unknown' } {
  if (fact !== undefined) return { value: fact.value, source: fact.source };
  if (isFact<number>(flat)) return { value: flat.value, source: flat.source };
  const number = positiveNumber(flat);
  if (number !== null) return { value: number, source: 'configured' };
  return { value: null, source: 'unknown' };
}

function booleanFact(fact: Fact<boolean> | undefined, flat: unknown): boolean | null {
  if (fact !== undefined) return fact.value;
  if (isFact<boolean>(flat)) return flat.value;
  return typeof flat === 'boolean' ? flat : null;
}

function pricingOf(
  facts: TierFacts | undefined,
  entry: TierCatalogEntry | ModelChoice | ModelChoiceView,
): ModelPricingFact | null {
  if (facts?.pricing !== undefined) return facts.pricing.value;
  const pricing = (entry as TierCatalogEntry).pricing;
  if (isFact<ModelPricingFact>(pricing)) return pricing.value;
  if (
    pricing !== null &&
    typeof pricing === 'object' &&
    'inputPerMTok' in pricing &&
    'outputPerMTok' in pricing
  ) {
    return pricing;
  }
  return null;
}

function normalizeEntry(
  entry: TierCatalogEntry | ModelChoice | ModelChoiceView,
): NormalizedTierModel {
  const facts = (entry as TierCatalogEntry).facts;
  const contextFact = facts?.contextWindow;
  const outputFact = facts?.maxOutputTokens;
  const context = knownLimit(
    contextFact,
    isFact(entry.contextWindow)
      ? entry.contextWindow
      : (entry.contextWindow ?? (entry as TierCatalogEntry).contextWindowTokens),
  );
  const output = knownLimit(
    outputFact,
    isFact(entry.maxOutputTokens) ? entry.maxOutputTokens : entry.maxOutputTokens,
  );
  const limits = resolveEffectiveModelLimits({
    contextWindowTokens: context.value,
    maxOutputTokens: output.value,
    contextWindowSource: context.source,
    maxOutputSource: output.source,
  });
  const verificationOk = entry.verification?.ok !== false;
  const available = (entry as TierCatalogEntry).available !== false && verificationOk;
  const pricing = pricingOf(facts, entry);
  const entryRecord = entry as TierCatalogEntry;
  const flatPricing =
    pricing === null &&
    (typeof entryRecord.inputPerMTok === 'number' || typeof entryRecord.outputPerMTok === 'number')
      ? {
          inputPerMTok: typeof entryRecord.inputPerMTok === 'number' ? entryRecord.inputPerMTok : 0,
          outputPerMTok:
            typeof entryRecord.outputPerMTok === 'number' ? entryRecord.outputPerMTok : 0,
          cacheReadPerMTok: null,
          cacheWritePerMTok: null,
          currency: 'USD' as const,
        }
      : null;
  return {
    id: entry.id,
    endpointId: entryRecord.endpointId,
    explicitTier: entryRecord.tier,
    available,
    status: entryRecord.status,
    verified: entryRecord.status === 'verified',
    imageInput: booleanFact(facts?.imageInput, entryRecord.imageInput),
    tools: booleanFact(facts?.tools, entryRecord.tools),
    reasoning: facts?.reasoning?.value ?? null,
    pricing: pricing ?? flatPricing,
    limits,
    contextKnown: context.value !== null,
    outputKnown: output.value !== null,
  };
}

type NormalizedTierModel = {
  readonly id: string;
  readonly endpointId: string | undefined;
  readonly explicitTier: ModelTier | undefined;
  readonly available: boolean;
  readonly status: 'candidate' | 'verified' | undefined;
  readonly verified: boolean;
  readonly imageInput: boolean | null;
  readonly tools: boolean | null;
  readonly reasoning: boolean | null;
  readonly pricing: ModelPricingFact | null;
  readonly limits: EffectiveModelLimits;
  readonly contextKnown: boolean;
  readonly outputKnown: boolean;
};

function sameEndpoint(
  entryEndpoint: string | undefined,
  authorizedEndpoint: string | undefined,
  catalogEndpoint: string | undefined,
): boolean {
  if (
    authorizedEndpoint !== undefined &&
    catalogEndpoint !== undefined &&
    authorizedEndpoint !== catalogEndpoint
  ) {
    return false;
  }
  if (entryEndpoint === undefined) return true;
  if (authorizedEndpoint !== undefined) return entryEndpoint === authorizedEndpoint;
  if (catalogEndpoint !== undefined) return entryEndpoint === catalogEndpoint;
  return true;
}

function fitsTask(model: NormalizedTierModel, task: TierTaskSignals): boolean {
  if (!model.available) return false;
  if (task.requiresImage !== false && model.imageInput === false) return false;
  if (task.requiresTools !== false && model.tools === false) return false;
  const minContext = task.minContextWindow ?? 8192;
  if (model.limits.contextWindowTokens < minContext) return false;
  if (task.estimatedInputTokens !== undefined) {
    const output = task.expectedOutputTokens ?? model.limits.maxOutputTokens;
    const safety = Math.ceil(model.limits.contextWindowTokens * 0.1);
    if (task.estimatedInputTokens + output + safety > model.limits.contextWindowTokens) {
      return false;
    }
  }
  return true;
}

function costOf(model: NormalizedTierModel): number | null {
  if (model.pricing === null) return null;
  return model.pricing.inputPerMTok + model.pricing.outputPerMTok;
}

function stableOrder(left: NormalizedTierModel, right: NormalizedTierModel): number {
  const leftCost = costOf(left);
  const rightCost = costOf(right);
  if (leftCost !== null && rightCost !== null && leftCost !== rightCost) {
    return leftCost - rightCost;
  }
  if (leftCost !== null && rightCost === null) return -1;
  if (leftCost === null && rightCost !== null) return 1;
  if (left.verified !== right.verified) return left.verified ? -1 : 1;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

function classifyTiers(
  models: readonly NormalizedTierModel[],
  catalog: TierCatalog,
): { fast: NormalizedTierModel | undefined; strong: NormalizedTierModel | undefined } {
  const explicitStrong = models.filter(
    (model) =>
      model.explicitTier === 'strong' ||
      model.id === catalog.strongModelId ||
      (model.explicitTier === undefined && model.reasoning === true),
  );
  const explicitFast = models.filter(
    (model) =>
      model.explicitTier === 'fast' ||
      model.id === catalog.fastModelId ||
      (model.explicitTier === undefined && model.reasoning === false),
  );
  const sorted = [...models].sort(stableOrder);
  let fast = [...explicitFast].sort(stableOrder)[0];
  let strong = [...explicitStrong].sort(stableOrder)[0];
  if (fast === undefined) fast = sorted.find((model) => model !== strong);
  if (strong === undefined && sorted.length >= 2) {
    const cheapest = sorted[0];
    const expensive = sorted[sorted.length - 1];
    const cheapCost = cheapest === undefined ? null : costOf(cheapest);
    const expensiveCost = expensive === undefined ? null : costOf(expensive);
    if (
      cheapest !== undefined &&
      expensive !== undefined &&
      cheapest !== expensive &&
      cheapCost !== null &&
      expensiveCost !== null &&
      expensiveCost >= cheapCost * 1.5
    ) {
      strong = expensive;
      fast ??= cheapest;
    }
  }
  if (fast === undefined) fast = sorted.find((model) => model !== strong);
  if (strong === fast) strong = sorted.find((model) => model !== fast);
  return { fast, strong };
}

function recomputeOf(model: NormalizedTierModel, task: TierTaskSignals): TierRecompute {
  const estimatedInputTokens = Math.max(0, Math.ceil(task.estimatedInputTokens ?? 0));
  const expectedOutputTokens = Math.max(
    0,
    Math.ceil(task.expectedOutputTokens ?? Math.min(model.limits.maxOutputTokens, 1024)),
  );
  const estimatedCostUsd =
    model.pricing === null
      ? null
      : (model.pricing.inputPerMTok * estimatedInputTokens +
          model.pricing.outputPerMTok * expectedOutputTokens) /
        1_000_000;
  return {
    modelId: model.id,
    contextWindowTokens: model.limits.contextWindowTokens,
    maxOutputTokens: model.limits.maxOutputTokens,
    contextWindowSource: model.limits.contextWindowSource,
    maxOutputSource: model.limits.maxOutputSource,
    conservative: model.limits.conservative,
    ...(model.limits.notice === undefined ? {} : { notice: model.limits.notice }),
    estimatedInputTokens,
    expectedOutputTokens,
    estimatedCostUsd,
  };
}

function triggerReasons(task: TierTaskSignals): string[] {
  const triggers: string[] = [];
  if (task.complexity === 'complex' || task.planning === true) triggers.push('complex_planning');
  if (task.highValue === true) triggers.push('high_value_task');
  const evidenceCount =
    task.noProgress?.evidencedCount ??
    task.noProgressEvidenceCount ??
    task.noProgressEvents?.length ??
    0;
  const evidenceBacked =
    task.noProgress?.evidenceBacked ?? task.evidenceBackedNoProgress ?? evidenceCount > 0;
  if (evidenceCount >= 2 && evidenceBacked) {
    triggers.push('evidence_backed_no_progress_x2');
  }
  return triggers;
}

/**
 * Choose a model tier within one authorized endpoint. `catalog` should carry
 * the endpoint id and only that endpoint's models; entries from another
 * endpoint are excluded even if they appear in the catalog.
 */
export function chooseTier(
  catalogInput: TierCatalog | TierCatalog['models'],
  task: TierTaskSignals,
  selection: TierSelection,
): TierChoice {
  const catalog: TierCatalog = Array.isArray(catalogInput)
    ? { models: catalogInput }
    : (catalogInput as TierCatalog);
  const authorizedEndpoint = selection.authorizedEndpointId ?? catalog.endpointId;
  const mode = selection.mode ?? selection.selection ?? 'auto';
  const pinnedId = selection.pinnedModelId ?? (mode === 'pinned' ? selection.modelId : undefined);
  const requiresAuthorization = task.highRisk === true;

  if (
    pinnedId !== undefined &&
    pinnedId.trim().length > 0 &&
    (mode === 'pinned' || selection.pinnedModelId !== undefined)
  ) {
    const pinned = catalog.models.find((entry) => entry.id === pinnedId);
    const normalized = pinned === undefined ? undefined : normalizeEntry(pinned);
    const reasons = ['pinned_exact_model', 'never_escalated_on_failure'];
    if (requiresAuthorization) reasons.push('high_risk_requires_explicit_authorization');
    const pinnedTier =
      normalized?.explicitTier ?? (normalized?.reasoning === true ? 'strong' : undefined);
    return {
      modelId: pinnedId,
      reason: reasons.join('+'),
      reasons,
      tier: pinnedTier ?? (normalized === undefined ? undefined : 'fast'),
      escalated: false,
      downgraded: false,
      fallback: false,
      requiresAuthorization,
      observationRoundsRemaining: 0,
      recomputed: normalized === undefined ? undefined : recomputeOf(normalized, task),
      nextSelection: {
        ...selection,
        mode: 'pinned',
        pinnedModelId: pinnedId,
        ...((pinnedTier ?? selection.lastTier)
          ? { lastTier: pinnedTier ?? selection.lastTier }
          : {}),
      },
      catalogEndpointId: catalog.endpointId,
    };
  }

  if (
    authorizedEndpoint !== undefined &&
    catalog.endpointId !== undefined &&
    authorizedEndpoint !== catalog.endpointId
  ) {
    return {
      modelId: undefined,
      reason: 'stop_no_model_on_authorized_endpoint+authorized_endpoint_mismatch',
      reasons: ['stop', 'authorized_endpoint_mismatch'],
      tier: undefined,
      escalated: false,
      downgraded: false,
      fallback: true,
      requiresAuthorization,
      observationRoundsRemaining: 0,
      recomputed: undefined,
      nextSelection: selection,
      catalogEndpointId: catalog.endpointId,
    };
  }

  const normalized = catalog.models
    .map(normalizeEntry)
    .filter((entry) => sameEndpoint(entry.endpointId, authorizedEndpoint, catalog.endpointId));
  const feasible = normalized.filter((model) => fitsTask(model, task));
  const sortedFeasible = [...feasible].sort(stableOrder);
  const firstFeasible = sortedFeasible[0];
  if (firstFeasible === undefined) {
    return {
      modelId: undefined,
      reason: 'stop_no_capable_model',
      reasons: ['stop', 'no_model_satisfies_required_capabilities_or_context'],
      tier: undefined,
      escalated: false,
      downgraded: false,
      fallback: true,
      requiresAuthorization,
      observationRoundsRemaining: 0,
      recomputed: undefined,
      nextSelection: selection,
      catalogEndpointId: catalog.endpointId,
    };
  }

  const { fast, strong } = classifyTiers(sortedFeasible, catalog);
  const triggers = triggerReasons(task);
  const previousStrong = selection.lastTier === 'strong';
  const observedRounds = selection.roundsSinceUpgrade ?? 0;
  const observing = previousStrong && observedRounds < TIER_OBSERVATION_ROUNDS;

  let selected: NormalizedTierModel;
  let tier: ModelTier;
  let escalated = false;
  let downgraded = false;
  let fallback = false;
  const reasons: string[] = [];

  if (triggers.length > 0) {
    if (strong !== undefined) {
      selected = strong;
      tier = 'strong';
      escalated = !previousStrong;
      reasons.push('auto_escalate', ...triggers);
      if (previousStrong) reasons.push('strong_retained');
    } else {
      selected = fast ?? firstFeasible;
      tier = 'fast';
      fallback = true;
      reasons.push('strong_unavailable', 'keep_available_fast_model');
    }
  } else if (observing) {
    if (strong !== undefined) {
      selected = strong;
      tier = 'strong';
      reasons.push(
        'observe_after_upgrade',
        `observation_round_${Math.min(observedRounds + 1, TIER_OBSERVATION_ROUNDS)}_of_${TIER_OBSERVATION_ROUNDS}`,
      );
    } else {
      selected = fast ?? firstFeasible;
      tier = 'fast';
      fallback = true;
      reasons.push('strong_unavailable', 'keep_available_model');
    }
  } else {
    selected = fast ?? strong ?? firstFeasible;
    tier = selected === strong ? 'strong' : 'fast';
    if (previousStrong && selected === fast) {
      downgraded = true;
      reasons.push('simple_segment', 'return_fast');
    } else {
      reasons.push('auto_default_fast_model');
      if (fast !== undefined) reasons.push('capable_fast_model');
    }
  }

  if (requiresAuthorization) reasons.push('high_risk_requires_explicit_authorization');

  const nextRounds =
    tier === 'strong' ? (escalated ? 0 : Math.min(TIER_OBSERVATION_ROUNDS, observedRounds + 1)) : 0;
  const observationRoundsRemaining =
    tier === 'strong' ? Math.max(0, TIER_OBSERVATION_ROUNDS - nextRounds) : 0;
  const nextSelection: TierSelection = {
    ...selection,
    mode: 'auto',
    lastTier: tier,
    roundsSinceUpgrade: nextRounds,
  };

  return {
    modelId: selected.id,
    reason: reasons.join('+'),
    reasons,
    tier,
    escalated,
    downgraded,
    fallback,
    requiresAuthorization,
    observationRoundsRemaining,
    recomputed: recomputeOf(selected, task),
    nextSelection,
    catalogEndpointId: catalog.endpointId,
  };
}

/** Record shape for a `tiers.json` ledger entry. */
export function tierLedgerRecord(choice: TierChoice): Record<string, unknown> {
  return {
    schemaVersion: 1,
    modelId: choice.modelId,
    reason: choice.reason,
    reasons: choice.reasons,
    tier: choice.tier,
    escalated: choice.escalated,
    downgraded: choice.downgraded,
    fallback: choice.fallback,
    requiresAuthorization: choice.requiresAuthorization,
    observationRoundsRemaining: choice.observationRoundsRemaining,
    recomputed: choice.recomputed ?? null,
    catalogEndpointId: choice.catalogEndpointId ?? null,
  };
}
