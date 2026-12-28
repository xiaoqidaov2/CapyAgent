import type { WorkflowCandidate } from '../../contracts/candidate.js';
import type { GameProfileRef } from '../../contracts/game.js';
import type { Trace, TraceStep } from '../../contracts/trace.js';
import type { Assertion } from '../../contracts/workflow.js';
import { canonicalJson, sha256Hex } from './canonical.js';
import { compile, LEDGER_FIELDS } from './compile.js';

/**
 * Capture assessment (T25). Deterministic gate over already-authorized traces:
 * only a repeated, bounded, assertion-complete, non-Work, non-replay window
 * segment with positive expected savings can become a Workflow proposal.
 */

export type CapturePrices = {
  /** Average baseline tokens for one run of the task (Skill + ReAct). */
  readonly baselineTokensPerRun: number;
  /** Average tokens for one assisted run after reusing the bounded workflow. */
  readonly assistedTokensPerRun: number;
  /** One-off tokens spent proposing/generating the workflow. */
  readonly generationTokens: number;
  /** One-off tokens spent validating the workflow. */
  readonly verificationTokens: number;
};

export type CaptureSegment = {
  readonly runId: string;
  readonly firstSeq: number;
  readonly lastSeq: number;
  readonly targetFingerprint: string;
  readonly entryAssertions: Assertion[];
  readonly goalAssertions: Assertion[];
  readonly progressFields: string[];
};

export type CaptureEnvironment = {
  readonly gameProfileRef: GameProfileRef;
  readonly envFingerprint: string;
  readonly targetFingerprint: string;
};

export type CaptureEvidence = {
  readonly traceHashes: readonly { readonly traceId: string; readonly sha256: string }[];
  readonly repetitions: number;
  readonly environment: CaptureEnvironment;
  readonly range: { readonly runId: string; readonly firstSeq: number; readonly lastSeq: number };
};

export type CaptureAssessment = {
  readonly decision: 'skip' | 'skill' | 'workflow';
  readonly reason: string;
  readonly segment?: CaptureSegment;
  readonly expectedSavings: number;
  readonly alternatives: readonly string[];
  readonly evidence?: CaptureEvidence;
  readonly candidate?: WorkflowCandidate;
};

const HOST_ACTION_KINDS: ReadonlySet<string> = new Set([
  'launchApp',
  'shell',
  'readFile',
  'writeFile',
  'applyPatch',
  'deletePath',
  'movePath',
  'makeDir',
  'searchFiles',
  'listDir',
  'osClick',
  'osKey',
  'clipboardRead',
  'clipboardWrite',
]);

const SAFE_SEGMENT_ACTIONS: ReadonlySet<string> = new Set([
  'tap',
  'key',
  'wait',
  'queryState',
  'screenshot',
  'fetchEvidence',
]);

function validatePrices(prices: CapturePrices): void {
  const entries = [
    ['baselineTokensPerRun', prices.baselineTokensPerRun],
    ['assistedTokensPerRun', prices.assistedTokensPerRun],
    ['generationTokens', prices.generationTokens],
    ['verificationTokens', prices.verificationTokens],
  ] as const;
  for (const [name, value] of entries) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new RangeError(`capture price ${name} must be a finite non-negative number`);
    }
  }
}

function envFingerprintOf(trace: Trace): string {
  const copy = { ...(trace.env as unknown as Record<string, unknown>) };
  delete copy.recordedAt;
  return sha256Hex(canonicalJson(copy));
}

function targetFingerprintOf(
  gameProfileRef: GameProfileRef,
  envFingerprint: string,
  taskGoalType: string,
): string {
  return sha256Hex(
    canonicalJson({
      gameProfileRef: {
        id: gameProfileRef.id,
        version: gameProfileRef.version,
        contentHash: gameProfileRef.contentHash,
      },
      envFingerprint,
      taskGoalType,
    }),
  );
}

function summarizingAssertion(assertion: Assertion): string {
  switch (assertion.kind) {
    case 'template':
      return `template:${assertion.templateId}:${String(assertion.threshold)}`;
    case 'ocr':
      return `ocr:${assertion.mode}:${assertion.text}:${String(assertion.threshold ?? '')}`;
    case 'pixel':
      return `pixel:${assertion.mode}:${assertion.color}`;
    case 'element':
      return `element:${assertion.state}:${assertion.target.strategy}`;
    case 'all':
    case 'any':
      return `${assertion.kind}:${assertion.of.map((item) => summarizingAssertion(item)).join(',')}`;
    case 'not':
      return `not:${summarizingAssertion(assertion.of as Assertion)}`;
  }
}

function assertionSignature(assertions: readonly Assertion[]): string {
  return assertions.map((assertion) => summarizingAssertion(assertion)).join('&');
}

function targetSignature(step: TraceStep): string {
  const target = step.action.target;
  if (target === undefined) return 'no-target';
  switch (target.strategy) {
    case 'normalized':
      return `normalized:${(target.x ?? 0).toFixed(2)},${(target.y ?? 0).toFixed(2)}`;
    case 'template':
      return `template:${target.templateId ?? ''}`;
    case 'ocr':
      return `ocr:${target.text ?? ''}`;
  }
}

function stepSignature(step: TraceStep): string {
  const action = step.action;
  if (action.kind === 'tap') return `tap:${targetSignature(step)}:${step.action.sideEffect}`;
  if (action.kind === 'key') {
    return `key:${(action.keys ?? []).join('+')}:${step.action.sideEffect}`;
  }
  const until = assertionSignature(action.until ?? []);
  return `${action.kind}:${step.action.sideEffect}:${until}`;
}

function segmentSignature(steps: readonly TraceStep[]): string {
  return steps.map((step) => stepSignature(step)).join(' > ');
}

/** Returns a stable issue code when a successful step cannot enter a bounded workflow. */
function stepIssue(step: TraceStep): string | undefined {
  if (step.beforeFrame === undefined || step.afterFrame === undefined) {
    return 'incomplete_evidence';
  }
  const { action } = step;
  if (step.hostAction !== undefined || HOST_ACTION_KINDS.has(action.kind)) {
    return 'host_side_effect';
  }
  if (action.sideEffect !== 'readOnly' && action.sideEffect !== 'reversible') {
    return 'unknown_effect';
  }
  if (!SAFE_SEGMENT_ACTIONS.has(action.kind)) {
    return action.kind === 'acquireWindow' || action.kind === 'drag' || action.kind === 'move'
      ? 'cross_window'
      : 'unknown_effect';
  }
  if (action.kind === 'tap') {
    if (action.target === undefined) return 'incomplete_evidence';
    const until = action.until ?? [];
    if (until.length === 0 && action.target.region === undefined) return 'postcondition_missing';
    return undefined;
  }
  if (action.kind === 'key') {
    if (action.keys === undefined || action.keys.length === 0) return 'unknown_effect';
    const until = action.until ?? [];
    if (until.length === 0) return 'postcondition_missing';
    return undefined;
  }
  if (action.kind === 'wait') {
    const until = action.until ?? [];
    if (until.length === 0) return 'postcondition_missing';
    return undefined;
  }
  // queryState / screenshot / fetchEvidence compile to an assertion step.
  const until = action.until ?? [];
  if (until.length === 0 && action.target?.region === undefined) return 'postcondition_missing';
  return undefined;
}

function collectLedgerFields(assertions: readonly Assertion[], into: string[]): void {
  for (const assertion of assertions) {
    if ('ledgerField' in assertion && assertion.ledgerField !== undefined) {
      if (!into.includes(assertion.ledgerField)) into.push(assertion.ledgerField);
    }
    switch (assertion.kind) {
      case 'all':
      case 'any':
        collectLedgerFields(assertion.of, into);
        break;
      case 'not':
        collectLedgerFields([assertion.of as Assertion], into);
        break;
      default:
        break;
    }
  }
}

function progressFieldsFor(
  goalAssertions: readonly Assertion[],
  steps: readonly TraceStep[],
): string[] {
  const fields: string[] = [];
  collectLedgerFields(goalAssertions, fields);
  for (const step of steps) {
    for (const field of Object.keys(step.ledgerDiff ?? {}).sort()) {
      if (!fields.includes(field)) fields.push(field);
    }
  }
  const known = fields.filter((field) => LEDGER_FIELDS.includes(field));
  return known.slice(0, 6);
}

function regionAround(
  x: number,
  y: number,
): {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
} {
  const size = 0.1;
  const left = Math.min(Math.max(x - size / 2, 0), 1 - size);
  const top = Math.min(Math.max(y - size / 2, 0), 1 - size);
  return { x: Number(left.toFixed(4)), y: Number(top.toFixed(4)), width: size, height: size };
}

function deriveEntryAssertions(trace: Trace, steps: readonly TraceStep[]): Assertion[] {
  if (trace.entryAssertions !== undefined && trace.entryAssertions.length > 0) {
    return trace.entryAssertions.map((assertion) => structuredClone(assertion));
  }
  const first = steps[0];
  const target = first?.action.target;
  if (target === undefined) return [];
  if (target.strategy === 'ocr' && target.text !== undefined) {
    return [
      {
        kind: 'ocr',
        mode: 'contains',
        text: target.text,
        region: target.region ?? { x: 0, y: 0, width: 1, height: 1 },
        threshold: 0.8,
      },
    ];
  }
  if (target.strategy === 'template' && target.templateId !== undefined) {
    return [
      {
        kind: 'template',
        templateId: target.templateId,
        region: target.region ?? { x: 0, y: 0, width: 1, height: 1 },
        threshold: 0.9,
      },
    ];
  }
  if (target.strategy === 'normalized' && target.x !== undefined && target.y !== undefined) {
    return [
      {
        kind: 'element',
        state: 'appears',
        target: { strategy: 'normalized', x: target.x, y: target.y },
        region: target.region ?? regionAround(target.x, target.y),
      },
    ];
  }
  return [];
}

function slugOf(value: string, fallback: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '.')
    .replace(/^\.+|\.+$/g, '')
    .replace(/\.{2,}/g, '.')
    .slice(0, 40);
  return slug !== '' ? slug : sha256Hex(fallback).slice(0, 8);
}

type CandidateSegment = {
  readonly trace: Trace;
  readonly steps: readonly TraceStep[];
  readonly firstSeq: number;
  readonly lastSeq: number;
  readonly signature: string;
  readonly targetFingerprint: string;
  readonly envFingerprint: string;
};

function skip(
  reason: string,
  alternatives: readonly string[] = ['继续 Skill + ReAct', '继续人工探索或补充更完整的成功轨迹'],
): CaptureAssessment {
  return { decision: 'skip', reason, expectedSavings: 0, alternatives };
}

export async function assessCapture(
  traces: readonly Trace[],
  prices: CapturePrices,
): Promise<CaptureAssessment> {
  validatePrices(prices);
  if (!Array.isArray(traces) || traces.length === 0) return skip('no_authorized_traces');

  let sawWindowTrace = false;
  let sawExcludedSource = false;
  let sawNoGoal = false;
  let sawUnsafe = false;
  let sawPostconditionMissing = false;
  let sawIncomplete = false;
  let sawOtherFailure = false;
  const candidateSegments: CandidateSegment[] = [];
  const targetFingerprints = new Set<string>();
  const envFingerprints = new Set<string>();

  for (const trace of traces) {
    if (trace.workspace !== undefined || trace.source === 'replay' || trace.source === 'probe') {
      sawExcludedSource = true;
      continue;
    }
    if (trace.source !== 'exploration' && trace.source !== 'recording') {
      sawExcludedSource = true;
      continue;
    }
    if (trace.gameProfileRef === undefined || trace.env === undefined) {
      sawIncomplete = true;
      continue;
    }
    sawWindowTrace = true;
    if (trace.goal === undefined || trace.goal.goalAssertions.length === 0) {
      sawNoGoal = true;
      continue;
    }
    if (trace.result !== 'success') {
      sawOtherFailure = true;
      continue;
    }
    if (trace.steps.length === 0) {
      sawIncomplete = true;
      continue;
    }
    const envFingerprint = envFingerprintOf(trace);
    const targetFingerprint = targetFingerprintOf(
      trace.gameProfileRef,
      envFingerprint,
      trace.goal.taskGoalType,
    );
    envFingerprints.add(envFingerprint);
    targetFingerprints.add(targetFingerprint);

    let current: TraceStep[] = [];
    const flush = (): void => {
      if (current.length === 0) return;
      const first = current[0];
      const last = current.at(-1);
      if (first === undefined || last === undefined) {
        current = [];
        return;
      }
      candidateSegments.push({
        trace,
        steps: [...current],
        firstSeq: first.seq,
        lastSeq: last.seq,
        signature: segmentSignature(current),
        targetFingerprint,
        envFingerprint,
      });
      current = [];
    };
    for (const step of trace.steps) {
      if (step.status !== 'success' || step.action.kind === 'done') {
        flush();
        continue;
      }
      const issue = stepIssue(step);
      if (issue === undefined) {
        current.push(step);
        continue;
      }
      flush();
      if (issue === 'postcondition_missing') sawPostconditionMissing = true;
      else if (issue === 'incomplete_evidence') sawIncomplete = true;
      else sawUnsafe = true;
    }
    flush();
  }

  if (candidateSegments.length === 0) {
    if (targetFingerprints.size > 1) {
      return skip('cross_window_or_environment_mismatch');
    }
    if (sawUnsafe) return skip('unsafe_or_unknown_effect_context_action');
    if (sawPostconditionMissing) return skip('postcondition_missing');
    if (sawIncomplete) return skip('incomplete_evidence');
    if (sawNoGoal) return skip('goal_not_verified');
    if (sawExcludedSource && !sawWindowTrace) return skip('work_or_replay_trace_not_compilable');
    if (sawOtherFailure) return skip('no_successful_window_trace');
    return skip('no_replayable_success_segment');
  }

  const grouped = new Map<string, CandidateSegment[]>();
  for (const segment of candidateSegments) {
    const key = `${segment.targetFingerprint}|${segment.signature}`;
    const list = grouped.get(key) ?? [];
    list.push(segment);
    grouped.set(key, list);
  }

  const eligible = [...grouped.values()]
    .filter((segments) => {
      const distinctTraces = new Set(segments.map((segment) => segment.trace.traceId));
      return segments.length >= 3 && distinctTraces.size >= 3;
    })
    .sort((left, right) => {
      if (right.length !== left.length) return right.length - left.length;
      const leftKey = `${left[0]?.targetFingerprint ?? ''}|${left[0]?.signature ?? ''}`;
      const rightKey = `${right[0]?.targetFingerprint ?? ''}|${right[0]?.signature ?? ''}`;
      return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
    });
  const chosen = eligible[0];
  if (chosen === undefined) {
    if (targetFingerprints.size > 1 || envFingerprints.size > 1) {
      return skip('cross_window_or_environment_mismatch');
    }
    if (candidateSegments.length >= 3) {
      return {
        decision: 'skill',
        reason:
          'divergent_repeated_segments:no_single_bounded_workflow; recommend an advisory Skill and keep ReAct',
        expectedSavings: 0,
        alternatives: ['继续 Skill + ReAct', '补充可重建的同模式成功轨迹'],
      };
    }
    if (sawUnsafe) return skip('unsafe_or_unknown_effect_context_action');
    if (sawPostconditionMissing) return skip('postcondition_missing');
    if (sawIncomplete) return skip('incomplete_evidence');
    if (sawNoGoal) return skip('goal_not_verified');
    if (sawExcludedSource && !sawWindowTrace) return skip('work_or_replay_trace_not_compilable');
    return skip('insufficient_repetition:need_3_successful_traces');
  }

  const representative = chosen[0];
  if (representative === undefined) return skip('no_replayable_success_segment');
  const trace = representative.trace;
  const gameProfileRef = trace.gameProfileRef;
  const goal = trace.goal;
  if (gameProfileRef === undefined || goal === undefined) return skip('goal_not_verified');

  const entryAssertions = deriveEntryAssertions(trace, representative.steps);
  if (entryAssertions.length === 0) return skip('entry_assertion_missing');
  const goalAssertions = goal.goalAssertions.map((assertion) => structuredClone(assertion));
  const progressFields = progressFieldsFor(goalAssertions, representative.steps);
  if (progressFields.length === 0) return skip('progress_fields_missing');
  if (representative.signature === '') return skip('no_replayable_success_segment');

  const segment: CaptureSegment = {
    runId: trace.traceId,
    firstSeq: representative.firstSeq,
    lastSeq: representative.lastSeq,
    targetFingerprint: representative.targetFingerprint,
    entryAssertions,
    goalAssertions,
    progressFields,
  };
  const distinctTraces = [...new Set(chosen.map((item) => item.trace.traceId))];
  const traceHashes = distinctTraces.map((traceId) => {
    const source = chosen.find((item) => item.trace.traceId === traceId)?.trace;
    return {
      traceId,
      sha256: sha256Hex(canonicalJson(source)),
    };
  });
  const environment: CaptureEnvironment = {
    gameProfileRef,
    envFingerprint: representative.envFingerprint,
    targetFingerprint: representative.targetFingerprint,
  };
  const repetitions = chosen.length;
  const expectedSavings =
    repetitions * (prices.baselineTokensPerRun - prices.assistedTokensPerRun) -
    prices.generationTokens -
    prices.verificationTokens;
  const evidence: CaptureEvidence = {
    traceHashes,
    repetitions,
    environment,
    range: {
      runId: trace.traceId,
      firstSeq: representative.firstSeq,
      lastSeq: representative.lastSeq,
    },
  };

  const segmentTrace: Trace = { ...trace, steps: [...representative.steps] };
  const workflowId = `capture.${slugOf(gameProfileRef.id, gameProfileRef.id)}.${slugOf(goal.taskGoalType, goal.taskGoalType)}`;
  const createdAt = trace.endedAt ?? trace.startedAt;
  const compiled = compile(segmentTrace, {
    workflowId,
    workflowName: `${goal.taskGoalType} bounded capture`,
    version: '1.0.0',
    createdAt,
    origin: 'evolution',
    confirmedProgressFields: progressFields,
  });

  if (!compiled.ok) {
    return {
      decision: 'skip',
      reason: `compile_rejected:${compiled.code}/${compiled.detail}`,
      expectedSavings: 0,
      alternatives: ['继续 Skill + ReAct', '补充更完整且可重建的成功轨迹'],
    };
  }

  if (!(expectedSavings > 0)) {
    return {
      decision: 'skill',
      reason: `workflow_not_cost_effective:expected_savings=${String(expectedSavings)}<=0; use advisory Skill + ReAct`,
      segment,
      expectedSavings,
      alternatives: ['继续 Skill + ReAct', '暂不编译 Workflow'],
      evidence,
    };
  }

  return {
    decision: 'workflow',
    reason: `repeated_${String(repetitions)}_segments_across_${String(distinctTraces.length)}_traces:expected_savings=${String(expectedSavings)}>0; deterministic gate passed`,
    segment,
    expectedSavings,
    alternatives: ['继续 Skill + ReAct', '若下次回放漂移则停用该 Workflow 并保留证据'],
    evidence,
    candidate: compiled.candidate,
  };
}
