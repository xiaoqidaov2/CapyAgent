import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { StateLedger } from '../../src/contracts/run.js';
import { NoProgressDetector } from '../../src/core/loop/no-progress.js';
import type { ModelChoiceView } from '../../src/model/discovery.js';
import { toModelChoice } from '../../src/model/discovery.js';
import { createModelRuntime } from '../../src/model/runtime.js';
import {
  chooseTier,
  TIER_OBSERVATION_ROUNDS,
  type TierCatalog,
  type TierCatalogEntry,
  type TierSelection,
  tierLedgerRecord,
} from '../../src/model/tiering.js';
import { modelContextLabel } from '../../src/renderer/state/runtime-config.js';

const PRICING = {
  inputPerMTok: 1,
  outputPerMTok: 2,
  cacheReadPerMTok: null,
  cacheWritePerMTok: null,
  currency: 'USD' as const,
};
const STRONG_PRICING = {
  inputPerMTok: 5,
  outputPerMTok: 10,
  cacheReadPerMTok: null,
  cacheWritePerMTok: null,
  currency: 'USD' as const,
};

function model(
  id: string,
  tier: 'fast' | 'strong',
  overrides: Partial<TierCatalogEntry> = {},
): TierCatalogEntry {
  return {
    id,
    endpointId: 'ep-1',
    tier,
    contextWindowTokens: 128_000,
    maxOutputTokens: 4_000,
    imageInput: true,
    tools: true,
    pricing: tier === 'fast' ? PRICING : STRONG_PRICING,
    ...overrides,
  };
}

function catalog(
  models: readonly TierCatalogEntry[] = [model('fast-1', 'fast'), model('strong-1', 'strong')],
): TierCatalog {
  return { endpointId: 'ep-1', models };
}

const AUTO: TierSelection = { mode: 'auto', authorizedEndpointId: 'ep-1' };

test('auto defaults to a capable fast model on the authorized endpoint', () => {
  const choice = chooseTier(catalog(), { complexity: 'standard' }, AUTO);
  assert.equal(choice.modelId, 'fast-1');
  assert.equal(choice.tier, 'fast');
  assert.equal(choice.escalated, false);
  assert.ok(choice.reason.includes('auto_default_fast_model'));
  assert.ok(choice.recomputed !== undefined);
  assert.equal(choice.recomputed.contextWindowTokens, 128_000);
  assert.equal(choice.recomputed.maxOutputTokens, 4_000);
  assert.ok(choice.recomputed.estimatedCostUsd !== null);
});

test('complex planning, high value and two evidenced no-progress events escalate strong', () => {
  for (const task of [
    { complexity: 'complex' as const },
    { planning: true },
    { highValue: true },
    {
      noProgress: { evidencedCount: 2, evidenceBacked: true },
    },
  ]) {
    const choice = chooseTier(catalog(), task, AUTO);
    assert.equal(choice.modelId, 'strong-1', JSON.stringify(task));
    assert.equal(choice.tier, 'strong');
    assert.equal(choice.escalated, true);
    assert.ok(choice.reason.includes('auto_escalate'));
    assert.equal(choice.recomputed?.modelId, 'strong-1');
    assert.ok((choice.recomputed?.estimatedCostUsd ?? 0) > 0);
  }
});

test('two no-progress signals escalate even on a simple segment, but only with evidence', () => {
  const choice = chooseTier(
    catalog(),
    { noProgress: { evidencedCount: 2, evidenceBacked: true }, simpleSegment: true },
    AUTO,
  );
  assert.equal(choice.modelId, 'strong-1');
  assert.equal(choice.escalated, true);
  assert.ok(choice.reason.includes('evidence_backed_no_progress_x2'));
  const notBacked = chooseTier(
    catalog(),
    { noProgressEvidenceCount: 2, evidenceBackedNoProgress: false },
    AUTO,
  );
  assert.equal(notBacked.modelId, 'fast-1');
  assert.equal(notBacked.escalated, false);
  assert.ok(notBacked.reason.includes('auto_default_fast_model'));
});

test('after an escalation at least two observation rounds stay strong before returning fast', () => {
  const first = chooseTier(catalog(), { complexity: 'complex' }, AUTO);
  assert.equal(first.modelId, 'strong-1');
  assert.equal(first.escalated, true);
  assert.equal(first.observationRoundsRemaining, TIER_OBSERVATION_ROUNDS);

  const second = chooseTier(
    catalog(),
    { complexity: 'simple', simpleSegment: true },
    first.nextSelection,
  );
  assert.equal(second.modelId, 'strong-1');
  assert.equal(second.tier, 'strong');
  assert.equal(second.escalated, false);
  assert.equal(second.downgraded, false);
  assert.ok(second.reason.includes('observe_after_upgrade'));
  assert.equal(second.observationRoundsRemaining, 1);

  const third = chooseTier(
    catalog(),
    { complexity: 'simple', simpleSegment: true },
    second.nextSelection,
  );
  assert.equal(third.modelId, 'strong-1');
  assert.equal(third.observationRoundsRemaining, 0);

  const fourth = chooseTier(
    catalog(),
    { complexity: 'simple', simpleSegment: true },
    third.nextSelection,
  );
  assert.equal(fourth.modelId, 'fast-1');
  assert.equal(fourth.tier, 'fast');
  assert.equal(fourth.downgraded, true);
  assert.ok(fourth.reason.includes('return_fast'));
});

test('pinnedNeverEscalates: failure never switches the manually chosen model', () => {
  const pinnedSelection: TierSelection = {
    mode: 'pinned',
    pinnedModelId: 'fast-1',
    authorizedEndpointId: 'ep-1',
  };
  const complex = chooseTier(
    catalog(),
    {
      complexity: 'complex',
      planning: true,
      highRisk: true,
      noProgress: { evidencedCount: 5, evidenceBacked: true },
    },
    pinnedSelection,
  );
  assert.equal(complex.modelId, 'fast-1');
  assert.equal(complex.escalated, false);
  assert.equal(complex.fallback, false);
  assert.ok(complex.reason.includes('pinned_exact_model'));
  assert.ok(complex.reason.includes('never_escalated_on_failure'));
  assert.equal(complex.requiresAuthorization, true);
  assert.ok(complex.reason.includes('high_risk_requires_explicit_authorization'));

  // Even when the endpoint no longer lists the pinned id, it is not replaced.
  const delisted = chooseTier(
    { endpointId: 'ep-1', models: [model('fast-1', 'fast'), model('strong-1', 'strong')].slice(1) },
    { complexity: 'complex' },
    pinnedSelection,
  );
  assert.equal(delisted.modelId, 'fast-1');
  assert.equal(delisted.recomputed, undefined);
  assert.ok(delisted.reason.includes('pinned_exact_model'));
});

test('selection never crosses the authorized endpoint and strong unavailability keeps a usable fallback', () => {
  const multiEndpoint: TierCatalog = {
    endpointId: 'ep-1',
    models: [
      model('fast-1', 'fast'),
      model('strong-1', 'strong', { endpointId: 'ep-2' }),
      model('fast-2', 'fast', { endpointId: 'ep-2' }),
    ],
  };
  const complex = chooseTier(multiEndpoint, { complexity: 'complex' }, AUTO);
  assert.equal(complex.modelId, 'fast-1');
  assert.equal(complex.escalated, false);
  assert.equal(complex.fallback, true);
  assert.ok(complex.reason.includes('strong_unavailable'));

  const mismatch = chooseTier(
    catalog(),
    { complexity: 'complex' },
    {
      ...AUTO,
      authorizedEndpointId: 'ep-2',
    },
  );
  assert.equal(mismatch.modelId, undefined);
  assert.equal(mismatch.fallback, true);
  assert.ok(mismatch.reason.includes('authorized_endpoint_mismatch'));

  const none = chooseTier(
    { endpointId: 'ep-1', models: [model('blind', 'fast', { imageInput: false })] },
    { complexity: 'standard', requiresImage: true },
    AUTO,
  );
  assert.equal(none.modelId, undefined);
  assert.ok(none.reason.includes('stop_no_capable_model'));
});

test('evidence cannot escalate to a tier that does not fit the reported model context', () => {
  const choice = chooseTier(
    catalog(),
    {
      estimatedInputTokens: 125_000,
      expectedOutputTokens: 4_000,
      noProgress: { evidencedCount: 2, evidenceBacked: true },
    },
    AUTO,
  );
  assert.equal(choice.modelId, undefined);
  assert.ok(choice.reasons.includes('no_model_satisfies_required_capabilities_or_context'));
});

test('unknown limits stay conservative with a local-only notice after recomputation', () => {
  const unknown: TierCatalogEntry = { id: 'only-id', endpointId: 'ep-1', tier: 'fast' };
  const choice = chooseTier(
    { endpointId: 'ep-1', models: [unknown] },
    { complexity: 'standard' },
    AUTO,
  );
  assert.equal(choice.modelId, 'only-id');
  assert.equal(choice.recomputed?.contextWindowTokens, 8192);
  assert.equal(choice.recomputed?.maxOutputTokens, 1024);
  assert.equal(choice.recomputed?.conservative, true);
  assert.match(choice.recomputed?.notice ?? '', /本地上限，非服务承诺/);
  assert.equal(choice.recomputed?.estimatedCostUsd, null, 'unknown pricing is not a zero bill');

  const facts = {
    id: 'only-id',
    name: 'only-id',
    contextWindow: { value: null, source: 'unknown' as const },
    maxOutputTokens: { value: null, source: 'unknown' as const },
    imageInput: { value: null, source: 'unknown' as const },
    tools: { value: null, source: 'unknown' as const },
    pricing: { value: null, source: 'unknown' as const },
    cache: { value: null, source: 'unknown' as const },
    status: 'candidate' as const,
  } satisfies ModelChoiceView;
  const label = modelContextLabel(facts);
  assert.match(label, /上下文未知/);
  assert.doesNotMatch(label, /1M|1,000,000|64k|65,536/i);
  const runtime = createModelRuntime({
    baseUrl: 'https://example.test/v1',
    apiKey: 'stub-key',
    endpointId: 'ep-1',
    modelId: 'auto',
  });
  const limits = runtime.limitsFor(toModelChoice(facts));
  assert.equal(limits.contextWindowTokens, 8192);
  assert.equal(limits.maxOutputTokens, 1024);
  assert.equal(limits.conservative, true);
  assert.match(limits.notice ?? '', /本地上限，非服务承诺/);
  const record = tierLedgerRecord(choice);
  assert.equal(record.schemaVersion, 1);
  assert.equal(record.modelId, 'only-id');
});

test('two evidenced no-progress detections across resets feed tier escalation', () => {
  const detector = new NoProgressDetector({ progressFields: ['quest.stage'], windowSteps: 3 });
  const ledger: StateLedger = {
    schemaVersion: 1,
    entries: {
      'quest.stage': {
        field: 'quest.stage',
        value: 1,
        source: 'observation',
        confidence: 'confirmed',
        stale: false,
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    },
    pendingSideEffects: [],
  };
  const sample = (step: number) => ({
    stepId: `step-${step}`,
    actionKind: 'tap' as const,
    actionDigest: `digest-${step}`,
    ledgerDiff: [],
    counts: true,
  });
  let verdict = detector.observe(sample(1), ledger);
  assert.equal(verdict.detected, false);
  verdict = detector.observe(sample(2), ledger);
  verdict = detector.observe(sample(3), ledger);
  assert.equal(verdict.detected, true);
  assert.equal(detector.evidenceCount, 1);
  assert.equal(verdict.evidenceCount, 1);
  detector.reset();
  detector.observe(sample(4), ledger);
  detector.observe(sample(5), ledger);
  verdict = detector.observe(sample(6), ledger);
  assert.equal(verdict.detected, true);
  assert.equal(detector.evidenceCount, 2);
  assert.equal(detector.evidence.length, 2);
  const choice = chooseTier(
    catalog(),
    {
      noProgress: {
        evidencedCount: detector.evidenceCount,
        evidenceBacked: detector.evidence.length >= 2,
      },
    },
    AUTO,
  );
  assert.equal(choice.modelId, 'strong-1');
  assert.equal(choice.escalated, true);
  assert.ok(choice.reason.includes('evidence_backed_no_progress_x2'));
  detector.clearEvidence();
  assert.equal(detector.evidenceCount, 0);
});
