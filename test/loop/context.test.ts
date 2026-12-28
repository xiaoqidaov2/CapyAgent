import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FrameRef } from '../../src/contracts/common.js';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import type { MemoryFact, MemoryRecall } from '../../src/contracts/memory.js';
import type {
  AnchorHit,
  ConstraintsLayer,
  GoalLayer,
  HistoryLayer,
  OcrHit,
  SkillLayer,
  TrajectoryStep,
} from '../../src/contracts/model.js';
import type { PendingSideEffect, StateLedger } from '../../src/contracts/run.js';
import { estimateImageTokens } from '../../src/contracts/tokens.js';
import {
  assembleDecisionPackage,
  CONSERVATIVE_LIMIT_NOTICE,
  type ContextInput,
  dedupeObservationRecords,
  estimateTextTokens,
  type ObservationRecord,
  recompressAfterContextOverflow,
  truncateText,
} from '../../src/core/loop/context.js';
import { p95RelativeUsageError, TokenCalibration } from '../../src/model/tokens.js';
import { assertionResult, HASH_A, START_MS } from './fixtures.js';

const constraints: ConstraintsLayer = {
  systemPolicy: 'Structured actions only.',
  dangerousElements: ['confirm purchase'],
  tools: ['screenshot', 'tap', 'done'],
};

const goal: GoalLayer = {
  goalText: 'Open the settings dialog',
  taskGoalType: 'navigation',
  goalAssertions: [
    {
      kind: 'template',
      templateId: 'goal',
      region: { x: 0, y: 0, width: 1, height: 1 },
      threshold: 0.9,
      ledgerField: 'screen',
    },
  ],
  authorizations: [],
};

function frameRef(index: number): FrameRef {
  return {
    sha256: `${index}`.padStart(64, '0'),
    relPath: `frames/${index}.png`,
    width: 1280,
    height: 720,
    space: 'screenshot',
    kind: 'full',
    capturedAt: new Date(START_MS).toISOString(),
  };
}

function ledgerWith(fields: Record<string, string | number>): StateLedger {
  const entries: StateLedger['entries'] = {};
  for (const [field, value] of Object.entries(fields)) {
    entries[field] = {
      field,
      value,
      source: 'observation',
      confidence: 'confirmed',
      stale: false,
      updatedAt: new Date(START_MS).toISOString(),
    };
  }
  return { schemaVersion: 1, entries, pendingSideEffects: [] };
}

function trajectoryOf(count: number, brief = 'tap the start button'): TrajectoryStep[] {
  return Array.from({ length: count }, (_, index) => ({
    stepId: `step-${String(index + 1).padStart(3, '0')}`,
    seq: index + 1,
    actionKind: 'tap' as const,
    result: 'success' as const,
    brief,
  }));
}

function ocrHits(count: number): OcrHit[] {
  return Array.from({ length: count }, (_, index) => ({
    text: `label ${index}`,
    region: { x: 0, y: 0, width: 0.1, height: 0.05 },
  }));
}

function anchorHits(count: number): AnchorHit[] {
  return Array.from({ length: count }, (_, index) => ({
    strategy: 'template' as const,
    label: `anchor ${index}`,
    point: { x: 0.5, y: 0.5 },
  }));
}

function baseInput(overrides: Partial<ContextInput> = {}): ContextInput {
  return {
    budget: { contextWindowTokens: 100_000, maxOutputTokens: 2_000 },
    constraints,
    goal,
    skill: { sections: [] },
    ledger: ledgerWith({ screen: 'main menu' }),
    latest: {
      frame: frameRef(1),
      anchors: [],
      ocr: [],
      assertions: [assertionResult(0, false)],
      capturedAt: new Date(START_MS).toISOString(),
    },
    history: [],
    trajectory: { steps: [], summaries: [] },
    ...overrides,
  };
}

test('assembles all six layers and reports per-layer tokens', () => {
  const { package: decision, report } = assembleDecisionPackage(
    baseInput({
      skill: {
        sections: [
          {
            skillId: 'skill-1',
            version: '1.0.0',
            title: 'Tap',
            content: 'Tap the button.',
            truncated: false,
          },
        ],
      },
      trajectory: { steps: trajectoryOf(2), summaries: [] },
    }),
  );

  assert.equal(decision.constraints.systemPolicy, 'Structured actions only.');
  assert.equal(decision.goal.goalText, 'Open the settings dialog');
  assert.equal(decision.skill.sections.length, 1);
  assert.equal(decision.ledger.entries.screen?.value, 'main menu');
  assert.equal(decision.observation.frame?.sha256, frameRef(1).sha256);
  assert.equal(decision.trajectory.steps.length, 2);
  assert.equal(report.compressed, false);
  assert.equal(report.degraded, false);
  assert.equal(
    report.totalTokens,
    Object.values(report.layerTokens).reduce((sum, value) => sum + value, 0),
  );
  assert.ok(report.layerTokens.observation >= 1000, 'a full frame is counted');
});

test('history frames never enter the package; only the latest frame is sent', () => {
  const history: ObservationRecord[] = [
    {
      stepId: 'step-001',
      frame: frameRef(1),
      anchors: [],
      ocr: [{ text: 'old', region: { x: 0, y: 0, width: 0.1, height: 0.1 } }],
      assertions: [assertionResult(0, true)],
      ledgerDiff: [],
    },
  ];
  const { package: decision } = assembleDecisionPackage(
    baseInput({
      history,
      latest: {
        frame: frameRef(2),
        anchors: [],
        ocr: [],
        assertions: [],
        capturedAt: new Date(START_MS).toISOString(),
      },
    }),
  );

  assert.equal(decision.observation.frame?.sha256, frameRef(2).sha256);
  assert.equal(decision.observation.ocr.length, 0, 'historical OCR is not re-sent as an image');
});

test('consecutive frames without a state change collapse to the change points', () => {
  const record = (
    step: number,
    passed: boolean,
    diff: ObservationRecord['ledgerDiff'],
  ): ObservationRecord => ({
    stepId: `step-00${step}`,
    frame: frameRef(step),
    anchors: [],
    ocr: [],
    assertions: [assertionResult(0, passed)],
    ledgerDiff: diff,
  });
  const kept = dedupeObservationRecords([
    record(1, false, []),
    record(2, false, []),
    record(3, false, [{ field: 'screen', before: 'menu', after: 'dialog' }]),
    record(4, false, [{ field: 'screen', before: 'menu', after: 'dialog' }]),
  ]);

  assert.deepEqual(
    kept.map((item) => item.stepId),
    ['step-001', 'step-003'],
  );
});

test('trajectory over its 20% share is trimmed and marked degraded', () => {
  const { package: decision, report } = assembleDecisionPackage(
    baseInput({
      budget: { contextWindowTokens: 6_000, maxOutputTokens: 1_000 },
      trajectory: {
        steps: trajectoryOf(80, 'tap a control that keeps moving'),
        summaries: ['old summary', 'mid summary', 'new summary'],
      },
    }),
  );

  assert.equal(report.compressed, true);
  assert.equal(report.degraded, true);
  assert.ok(decision.trajectory.steps.length < 80);
  assert.ok(decision.trajectory.summaries.length <= 2);
  // Usable window 6000 - 1000 output - 300 reserve = 4700; the layer cap is 20%.
  assert.ok(
    report.layerTokens.trajectory <= Math.floor(4700 * 0.2),
    `trajectory used ${report.layerTokens.trajectory} tokens`,
  );
  // The newest steps survive; the oldest are dropped.
  assert.equal(decision.trajectory.steps.at(-1)?.stepId, 'step-080');
});

test('skill sections are cut to the most relevant prefix and the last one is truncated', () => {
  const sections = Array.from({ length: 6 }, (_, index) => ({
    skillId: `skill-${index}`,
    version: '1.0.0',
    title: `Section ${index}`,
    content: 'x'.repeat(8_000),
    truncated: false,
  }));
  const skill: SkillLayer = { sections };
  const { package: decision, report } = assembleDecisionPackage(
    baseInput({
      budget: { contextWindowTokens: 8_000, maxOutputTokens: 1_000 },
      skill,
    }),
  );

  assert.equal(report.compressed, true);
  assert.ok(decision.skill.sections.length < sections.length);
  assert.equal(decision.skill.sections.at(-1)?.truncated, true);
});

test('observation lists are capped so anchors and OCR never crowd out the frame', () => {
  const { package: decision, report } = assembleDecisionPackage(
    baseInput({
      latest: {
        frame: frameRef(1),
        anchors: anchorHits(200),
        ocr: ocrHits(200),
        assertions: Array.from({ length: 40 }, (_, index) => assertionResult(index, true)),
        capturedAt: new Date(START_MS).toISOString(),
      },
    }),
  );

  assert.equal(report.compressed, true);
  assert.ok(decision.observation.ocr.length <= 20);
  assert.ok(decision.observation.anchors.length <= 20);
  assert.ok(decision.observation.assertions.length <= 10);
  assert.equal(decision.observation.frame?.sha256, frameRef(1).sha256);
});

test('stale ledger entries are trimmed first and goal-linked fields survive', () => {
  const fields: Record<string, string> = {};
  for (let index = 0; index < 120; index += 1)
    fields[`field.${index}`] = `value ${index}`.repeat(4);
  fields.screen = 'settings dialog';
  const ledger = ledgerWith(fields);
  const { package: decision, report } = assembleDecisionPackage(
    baseInput({
      budget: { contextWindowTokens: 6_000, maxOutputTokens: 1_000 },
      ledger,
    }),
  );

  assert.equal(report.compressed, true);
  assert.equal(decision.ledger.entries.screen?.value, 'settings dialog');
  assert.ok(Object.keys(decision.ledger.entries).length < Object.keys(fields).length);
});

test('constraints and goal are never trimmed, and an impossible package fails loudly', () => {
  const hugeGoal: GoalLayer = {
    ...goal,
    goalText: 'g'.repeat(20_000),
  };
  assert.throws(
    () =>
      assembleDecisionPackage(
        baseInput({
          budget: { contextWindowTokens: 4_000, maxOutputTokens: 1_000 },
          goal: hugeGoal,
        }),
      ),
    (error: unknown) =>
      error instanceof CapyAgentError &&
      error.code === ERROR.MODEL_CAPABILITY_UNSUPPORTED &&
      error.detail === 'context_window_exceeded',
  );
});

test('explicit images reduce the layer budget before optional context is trimmed', () => {
  const section = {
    skillId: 'fixture',
    version: '1.0.0',
    title: 'Fixture',
    content: 'x'.repeat(4_400),
    truncated: false,
  };
  const input = baseInput({
    budget: {
      contextWindowTokens: 10_000,
      maxOutputTokens: 1_000,
      systemPromptTokens: 400,
      toolSchemaTokens: 100,
    },
    skill: { sections: [section] },
  });
  const withoutImages = assembleDecisionPackage(input);
  const withImages = {
    ...input,
    budget: { ...input.budget, explicitImageTokens: 3_000 },
  };
  const { package: decision, report } = assembleDecisionPackage(withImages);

  assert.deepEqual(withoutImages.package.skill.sections, [section]);
  assert.equal(decision.skill.sections[0]?.truncated, true);
  assert.deepEqual(decision.goal, input.goal);
  assert.deepEqual(decision.constraints, input.constraints);
  assert.equal(decision.observation.frame?.sha256, input.latest.frame?.sha256);
  assert.equal(report.contextWindowTokens, 10_000);
  assert.equal(report.maxOutputTokens, 1_000);
  assert.equal(report.budget.explicitImageTokens, 3_000);
  assert.equal(report.budget.availableTokens, 4_500);
  assert.equal(report.totalTokens + report.budget.remainingTokens, 4_500);
  assert.equal(
    recompressAfterContextOverflow(withImages, { hasExternalEffects: false }).report.budget
      .availableTokens,
    4_500,
  );
});

test('images that leave no room for a decision package are refused locally', () => {
  assert.throws(
    () =>
      assembleDecisionPackage(
        baseInput({
          budget: {
            contextWindowTokens: 8_192,
            maxOutputTokens: 1_024,
            explicitImageTokens: estimateImageTokens(8_192, 8_192),
          },
        }),
      ),
    (error: unknown) =>
      error instanceof CapyAgentError &&
      error.code === ERROR.MODEL_CAPABILITY_UNSUPPORTED &&
      error.detail === 'context_window_exceeded',
  );
});

test('a window too small for output and reserves is refused', () => {
  assert.throws(
    () =>
      assembleDecisionPackage(
        baseInput({ budget: { contextWindowTokens: 1_000, maxOutputTokens: 2_000 } }),
      ),
    (error: unknown) =>
      error instanceof CapyAgentError && error.code === ERROR.MODEL_CAPABILITY_UNSUPPORTED,
  );
});

test('token estimates and text truncation are deterministic', () => {
  assert.equal(estimateTextTokens('abcd'), 1);
  assert.equal(estimateTextTokens('中文'), 2);
  assert.equal(truncateText('abcdefgh', 10), 'abcdefgh');
  const cut = truncateText('x'.repeat(400), 10);
  assert.ok(cut.endsWith('…'));
  assert.ok(estimateTextTokens(cut) <= 10);
  assert.equal(truncateText('anything', 0), '');
  assert.equal(
    assembleDecisionPackage(baseInput()).package.constraints.systemPolicy,
    constraints.systemPolicy,
  );
  assert.equal(HASH_A.length, 64);
});

test('image tokens come from the size table, with the tiling rule as fallback', () => {
  assert.equal(estimateImageTokens(1280, 720), 1105);
  assert.equal(estimateImageTokens(1920, 1080), 2125);
  // 640×360 → 2×1 tiles → 85 + 170×2.
  assert.equal(estimateImageTokens(640, 360), 425);

  const large = frameRef(1);
  const report = assembleDecisionPackage(
    baseInput({
      latest: {
        frame: { ...large, width: 1920, height: 1080 },
        anchors: [],
        ocr: [],
        assertions: [],
        capturedAt: new Date(START_MS).toISOString(),
      },
    }),
  ).report;
  assert.ok(
    report.layerTokens.observation >= 2125,
    `expected the 1080p image estimate, got ${report.layerTokens.observation}`,
  );
});

function historyLayer(count: number): HistoryLayer {
  return {
    turns: Array.from({ length: count }, (_, index) => ({
      goalText: `round ${index + 1}`,
      conclusion: { terminal: 'Done' as const, summary: `finished ${index + 1}` },
      evidence: [`evidence ${index + 1}`],
      at: new Date(START_MS + index).toISOString(),
    })),
    summary: 'older rounds',
    tokens: 0,
    compressed: false,
    droppedTurns: 0,
  };
}

test('session history is the seventh layer and is trimmed to the newest three rounds', () => {
  const { package: decision, report } = assembleDecisionPackage(
    baseInput({ sessionHistory: historyLayer(5) }),
  );
  assert.equal(decision.history.turns.length, 3);
  assert.equal(decision.history.turns[0]?.goalText, 'round 3');
  assert.equal(decision.history.droppedTurns, 2);
  assert.equal(decision.history.compressed, true);
  assert.ok(report.layerTokens.history > 0);
  assert.ok(
    report.layerTokens.trajectory <= Math.floor(0.1 * (100_000 - 2_000 - 1_024)),
    `trajectory used ${report.layerTokens.trajectory}`,
  );
  assert.ok(report.compressed);
});

test('without session history the trajectory layer keeps its full 20 percent', () => {
  const { package: decision, report } = assembleDecisionPackage(baseInput());
  assert.deepEqual(decision.history.turns, []);
  assert.equal(decision.history.tokens, 0);
  assert.equal(report.layerTokens.history, 0);
  assert.ok(
    report.layerTokens.trajectory <= Math.floor(0.2 * (100_000 - 2_000 - 1_024)) + 1,
    `trajectory used ${report.layerTokens.trajectory}`,
  );
});

test('unknownIsNotOneMillion: unknown limits use 8192/1024 local guard and say so', () => {
  const { report } = assembleDecisionPackage(
    baseInput({ budget: { contextWindowTokens: null, maxOutputTokens: null } }),
  );
  assert.equal(report.contextWindowTokens, 8192);
  assert.equal(report.maxOutputTokens, 1024);
  assert.equal(report.limitSource.conservative, true);
  assert.equal(report.limitSource.contextWindow, 'conservative');
  assert.equal(report.limitSource.maxOutputTokens, 'conservative');
  assert.equal(report.limitSource.notice, CONSERVATIVE_LIMIT_NOTICE);
  assert.match(CONSERVATIVE_LIMIT_NOTICE, /本地上限，非服务承诺/);
  assert.notEqual(report.contextWindowTokens, 1_000_000);
  assert.notEqual(report.contextWindowTokens, 65_536);
  const sequential = report.budget.systemPromptTokens + report.budget.toolSchemaTokens;
  assert.equal(report.budget.safetyMarginTokens, Math.ceil(8192 * 0.1));
  assert.equal(report.budget.availableTokens, 8192 - sequential - 1024 - Math.ceil(8192 * 0.1));
  assert.ok(
    report.totalTokens +
      report.budget.outputReserveTokens +
      report.budget.safetyMarginTokens +
      sequential <=
      report.contextWindowTokens,
  );
  // A known smaller limit is used as-is rather than widened to the guard.
  const knownSmall = assembleDecisionPackage(
    baseInput({
      budget: { contextWindowTokens: 4_000, maxOutputTokens: 500 },
    }),
  ).report;
  assert.equal(knownSmall.contextWindowTokens, 4_000);
  assert.equal(knownSmall.maxOutputTokens, 500);
  assert.equal(knownSmall.limitSource.conservative, false);
});

test('known limits are split after real system/tools cost, output and 10% safety', () => {
  const { report } = assembleDecisionPackage(
    baseInput({
      budget: {
        contextWindowTokens: 16_000,
        maxOutputTokens: 1_500,
        systemPromptTokens: 900,
        toolSchemaTokens: 300,
      },
    }),
  );
  assert.equal(report.contextWindowTokens, 16_000);
  assert.equal(report.maxOutputTokens, 1_500);
  assert.equal(report.budget.systemPromptTokens, 900);
  assert.equal(report.budget.toolSchemaTokens, 300);
  assert.equal(report.budget.outputReserveTokens, 1_500);
  assert.equal(report.budget.safetyMarginTokens, 1_600);
  assert.equal(report.budget.availableTokens, 16_000 - 900 - 300 - 1_500 - 1_600);
  assert.equal(report.totalTokens + report.budget.remainingTokens, report.budget.availableTokens);
  assert.ok(report.cachedPrefix.tokens > 0);
  assert.equal(report.cachedPrefix.tokens + report.dynamicTokens, report.totalTokens);
  assert.deepEqual(report.cachedPrefix.layers, ['constraints', 'goal', 'skill']);
  assert.ok(report.sources.some((source) => source.layer === 'goal'));
  assert.ok(report.compressionEvents.every((event) => event.layer !== 'goal'));
});

function longPendingSideEffect(): PendingSideEffect {
  return {
    stepId: 'step-100',
    actionDigest: 'digest-pending',
    sideEffect: 'dangerous',
    status: 'possibly_executed',
    confirmation: 'pending',
    recordedAt: new Date(START_MS).toISOString(),
  };
}

function memoryFact(index: number, text: string): MemoryFact {
  return {
    id: `memory-${index}`,
    rev: 1,
    scope: { workspaceRoots: ['C:/work'], appIds: [], accountAliases: [] },
    kind: 'procedure',
    text,
    sourceRunId: 'run-17',
    evidenceHash: HASH_A,
    confirmedAt: new Date(START_MS).toISOString(),
    expiresAt: null,
    status: 'confirmed',
  };
}

function memoryRecallOf(facts: MemoryFact[]): MemoryRecall {
  return {
    facts,
    hits: facts.length,
    tokens: facts.reduce((sum, fact) => sum + estimateTextTokens(fact.text), 0),
    maxTokens: 512,
    limit: 3,
    truncated: false,
    considered: facts.length,
  };
}

test('boundedLongRun: 100 rounds with long output, repeated frames and summaries stay bounded', () => {
  const pending = longPendingSideEffect();
  const ledger: StateLedger = {
    ...ledgerWith({ screen: 'settings dialog' }),
    pendingSideEffects: [pending],
  };
  const boundedGoal: GoalLayer = {
    ...goal,
    goalText: 'Open the settings dialog, preserve the latest pending effect verbatim.',
    authorizations: ['auth_ref_explicit_user_approval'],
  };
  const history: ObservationRecord[] = Array.from({ length: 100 }, (_, index) => ({
    stepId: `step-${String(index + 1).padStart(3, '0')}`,
    frame: frameRef(index < 60 ? 1 : 2 + (index % 3)),
    anchors: anchorHits(2),
    ocr: [{ text: `old label ${index}`, region: { x: 0, y: 0, width: 0.1, height: 0.05 } }],
    assertions: [assertionResult(0, index % 9 === 0)],
    ledgerDiff:
      index % 7 === 0 ? [{ field: 'screen', before: 'menu', after: `state ${index}` }] : [],
  }));
  const trajectory = {
    steps: trajectoryOf(100, 'long repetitive step that must eventually be compressed'),
    summaries: [
      'stage 1: early steps',
      'stage 2: mid steps',
      'temporary authorization auth_7f3a approved for one tap',
      'stage 4: later steps',
      'stage 5: latest steps',
    ],
    toolResult: {
      stepId: 'step-100',
      actionKind: 'shell' as const,
      ok: true,
      cached: false,
      summary: 'x'.repeat(40_000),
      truncated: false,
      artifact: { relPath: 'artifacts/tool-100.txt', sha256: HASH_A, bytes: 40_000 },
    },
  };
  const { package: decision, report } = assembleDecisionPackage(
    baseInput({
      budget: {
        contextWindowTokens: 8_192,
        maxOutputTokens: 1_024,
        systemPromptTokens: 400,
        toolSchemaTokens: 200,
      },
      constraints,
      goal: boundedGoal,
      ledger,
      latest: {
        frame: frameRef(1),
        anchors: anchorHits(5),
        ocr: ocrHits(5),
        assertions: [assertionResult(0, true)],
        capturedAt: new Date(START_MS).toISOString(),
      },
      history,
      sessionHistory: historyLayer(20),
      trajectory,
      summarySources: ['model.summary@stage-1', 'model.summary@stage-2'],
    }),
  );

  assert.ok(report.totalTokens <= report.budget.availableTokens);
  assert.ok(
    report.totalTokens +
      report.budget.outputReserveTokens +
      report.budget.safetyMarginTokens +
      report.budget.systemPromptTokens +
      report.budget.toolSchemaTokens <=
      report.contextWindowTokens,
  );
  assert.deepEqual(decision.constraints, constraints);
  assert.deepEqual(decision.goal, boundedGoal);
  assert.deepEqual(decision.ledger.pendingSideEffects, [pending]);
  assert.equal(decision.ledger.entries.screen?.value, 'settings dialog');
  assert.ok(decision.history.turns.length <= 3);
  assert.ok(decision.history.turns.length > 0);
  assert.ok(decision.trajectory.steps.length < 100);
  assert.ok(decision.trajectory.summaries.length <= 2);
  assert.ok(decision.trajectory.toolResult !== undefined);
  assert.ok(
    decision.trajectory.toolResult.summary.length < 10_000,
    'long tool output is truncated, with the artifact reference kept',
  );
  assert.equal(decision.trajectory.toolResult.artifact?.relPath, 'artifacts/tool-100.txt');
  assert.ok(report.compressed);
  assert.ok(
    report.compressionEvents.some((event) => event.reason === 'duplicate_frame') ||
      report.dropReasons.some((item) => item.reason === 'duplicate_frame'),
  );
  assert.ok(report.compressionEvents.some((event) => event.reason === 'history_over_budget'));
  assert.ok(report.compressionEvents.some((event) => event.reason === 'trajectory_over_budget'));
  assert.ok(report.compressionEvents.some((event) => event.reason === 'summary_sanitized'));
  for (const summary of decision.trajectory.summaries) {
    assert.doesNotMatch(summary, /auth_7f3a/);
  }
  for (const item of report.summaries) {
    assert.ok(item.source.length > 0, 'every retained summary has provenance');
  }
  assert.ok(report.archivedEvidence.length > 0);
  assert.ok(report.dynamicTokens >= 0);
  assert.ok(report.dropReasons.every((item) => item.count > 0));
  // The JSONL ledger record is what `context.jsonl` stores per decision.
  const line = JSON.stringify({
    schemaVersion: 1,
    totalTokens: report.totalTokens,
    layerTokens: report.layerTokens,
  });
  assert.ok(JSON.parse(line).totalTokens <= report.contextWindowTokens);
});

test('memory recall tokens count into the ledger layer and stay within the 512-token cap', () => {
  const facts = [
    memoryFact(1, 'Use the settings dialog first. '.repeat(80)),
    memoryFact(2, 'Confirm the safe path before tapping. '.repeat(80)),
    memoryFact(3, 'Keep the account selector visible. '.repeat(80)),
  ];
  const recall = memoryRecallOf(facts);
  const withMemory = assembleDecisionPackage(
    baseInput({ memory: { recall, considered: recall.considered } }),
  ).report;
  assert.equal(withMemory.memory.capTokens, 512);
  assert.ok(withMemory.memory.tokens <= 512);
  assert.ok(withMemory.memory.lines.length <= 3);
  assert.equal(withMemory.memory.truncated, true);
  assert.ok(withMemory.sources.some((source) => source.layer === 'memory'));
  const withoutMemory = assembleDecisionPackage(baseInput()).report;
  assert.ok(
    withMemory.layerTokens.ledger > withoutMemory.layerTokens.ledger,
    'memory tokens are part of the ledger layer',
  );
  assert.equal(
    withMemory.sources.find((source) => source.layer === 'memory')?.tokens,
    withMemory.memory.tokens,
  );
  assert.ok(withMemory.compressionEvents.some((event) => event.reason === 'memory_over_cap'));
});

test('actual provider usage calibrates estimates and P95 error stays under 20%', () => {
  const calibration = new TokenCalibration();
  const raws = Array.from({ length: 40 }, (_, index) => 900 + index * 15);
  const samples: { estimatedTokens: number; actualInputTokens: number }[] = [];
  for (const raw of raws) {
    const actual = Math.round(raw * 1.42);
    // First estimate is before the provider observation; the rest use calibration.
    samples.push({ estimatedTokens: calibration.estimate(raw), actualInputTokens: actual });
    calibration.observe(raw, actual);
  }
  // Warm-up sample is intentionally conservative; known samples after one
  // observation must meet the P95 < 20% target.
  const p95 = p95RelativeUsageError(samples.slice(1));
  assert.ok(p95 !== undefined && p95 < 0.2, `P95 relative error was ${String(p95)}`);
  assert.ok(calibration.sampleCount >= 40);
  const report = assembleDecisionPackage(
    baseInput({
      calibration: {
        factor: 1.2,
        previous: { estimatedTokens: 1_000, actualInputTokens: 1_150 },
      },
    }),
  ).report;
  assert.equal(report.calibration.factor, 1.2);
  assert.equal(report.calibration.calibratedTotalTokens, report.totalTokens);
  assert.ok(report.calibration.rawTotalTokens < report.calibration.calibratedTotalTokens);
  assert.ok(
    report.calibration.previousErrorRatio !== undefined &&
      report.calibration.previousErrorRatio < 0.2,
  );
});

test('overflow recovery recompresses once only without external effects', () => {
  const input = baseInput({
    budget: { contextWindowTokens: 6_000, maxOutputTokens: 1_000 },
    trajectory: {
      steps: trajectoryOf(80, 'step that needs compression after overflow'),
      summaries: ['summary one', 'summary two'],
    },
    skill: {
      sections: Array.from({ length: 8 }, (_, index) => ({
        skillId: `skill-${index}`,
        version: '1.0.0',
        title: `Section ${index}`,
        content: 'guidance '.repeat(800),
        truncated: false,
      })),
    },
  });
  const normal = assembleDecisionPackage(input);
  const retried = recompressAfterContextOverflow(input, {
    hasExternalEffects: false,
    previousAttempts: 0,
  });
  assert.equal(retried.report.overflowRetry, true);
  assert.ok(retried.report.totalTokens <= normal.report.totalTokens);
  assert.ok(
    retried.report.compressionEvents.some(
      (event) => event.reason === 'overflow_retry' && event.action === 'retry',
    ),
  );
  assert.throws(
    () =>
      recompressAfterContextOverflow(input, {
        hasExternalEffects: true,
        previousAttempts: 0,
      }),
    (error: unknown) =>
      error instanceof CapyAgentError &&
      error.detail === 'overflow_recovery_blocked_external_effects',
  );
  assert.throws(
    () =>
      recompressAfterContextOverflow(input, {
        hasExternalEffects: false,
        previousAttempts: 1,
      }),
    (error: unknown) =>
      error instanceof CapyAgentError && error.detail === 'overflow_recovery_limit',
  );
  assert.throws(
    () =>
      assembleDecisionPackage(
        baseInput({
          budget: { contextWindowTokens: 2_000, maxOutputTokens: 1_000 },
          goal: { ...goal, goalText: 'g'.repeat(20_000) },
        }),
      ),
    (error: unknown) =>
      error instanceof CapyAgentError && error.detail === 'context_window_exceeded',
  );
});
