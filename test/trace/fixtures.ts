import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import type { FrameRef } from '../../src/contracts/common.js';
import type { Frame } from '../../src/contracts/device.js';
import type { BudgetSnapshot, PendingSideEffect, RunCheckpoint } from '../../src/contracts/run.js';
import type { ModelCallRecord, TraceStep } from '../../src/contracts/trace.js';
import type { Assertion, AssertionResult } from '../../src/contracts/workflow.js';
import { ledgerDigest } from '../../src/core/loop/integrity.js';
import type { AssertionEvaluator, Clock } from '../../src/core/loop/ports.js';

export const CAPTURED_AT = '2026-12-09T00:00:00Z';
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

export class ManualClock implements Clock {
  private current: number;

  constructor(start: number) {
    this.current = start;
  }

  now(): number {
    return this.current;
  }

  advance(ms: number): void {
    this.current += ms;
  }
}

export async function tempRoot(t: TestContext): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'capyagent-trace-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

export function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

export function makeFrame(data: Frame['data'] = PNG_BYTES, overrides: Partial<Frame> = {}): Frame {
  return {
    data,
    mime: 'image/png',
    width: 4,
    height: 3,
    space: 'screenshot',
    mode: 'frame_pool',
    capturedAt: CAPTURED_AT,
    captureMs: 2,
    contentHash: sha256Hex(data),
    ...overrides,
  };
}

export function makeFrameRef(hash: string = 'a'.repeat(64)): FrameRef {
  return {
    sha256: hash,
    relPath: `blobs/sha256/${hash.slice(0, 2)}/${hash}.png`,
    width: 4,
    height: 3,
    space: 'screenshot',
    kind: 'full',
    capturedAt: CAPTURED_AT,
  };
}

export function makeStep(seq: number, overrides: Partial<TraceStep> = {}): TraceStep {
  return {
    seq,
    startedAt: CAPTURED_AT,
    durationMs: 15,
    beforeFrame: makeFrameRef(),
    action: {
      kind: 'tap',
      target: { strategy: 'normalized', x: 0.5, y: 0.25 },
      sideEffect: 'readOnly',
    },
    assertionResults: [],
    status: 'success',
    ...overrides,
  };
}

export function makeModelCall(callId: string): ModelCallRecord {
  return {
    callId,
    purpose: 'act',
    usage: { inputTokens: 12, outputTokens: 4 },
    cost: null,
    at: CAPTURED_AT,
  };
}

export function makePendingEffect(overrides: Partial<PendingSideEffect> = {}): PendingSideEffect {
  return {
    stepId: 'step-4',
    actionDigest: 'digest-1',
    sideEffect: 'irreversible',
    status: 'possibly_executed',
    confirmation: 'pending',
    recordedAt: CAPTURED_AT,
    ...overrides,
  };
}

export function makeBudget(overrides: Partial<BudgetSnapshot> = {}): BudgetSnapshot {
  return {
    stepsUsed: 3,
    durationMs: 1200,
    tokensUsed: 900,
    costUsed: null,
    ...overrides,
  };
}

export function makeCheckpoint(overrides: Partial<RunCheckpoint> = {}): RunCheckpoint {
  const checkpoint: RunCheckpoint = {
    runId: 'run-1',
    seq: 7,
    mode: 'rerun',
    schemaVersion: 1,
    workflowRef: { id: 'wf-1', version: '1.0.0', contentHash: 'b'.repeat(64) },
    workflowState: { stepId: 'step-3', attempt: 1, counters: { retries: 1 } },
    ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
    ledgerHash: '0'.repeat(64),
    pendingSideEffects: [],
    budget: makeBudget(),
    envFingerprint: 'env-fingerprint-digest',
    traceSeq: 3,
    createdAt: CAPTURED_AT,
    ...overrides,
  };
  return {
    ...checkpoint,
    ledgerHash: overrides.ledgerHash ?? ledgerDigest(checkpoint.ledger),
  };
}

export function makeAssertion(): Assertion {
  return {
    kind: 'pixel',
    mode: 'point',
    color: '#ffffff',
    region: { x: 0, y: 0, width: 0.25, height: 0.25 },
    point: { x: 0.1, y: 0.1 },
  };
}

export type AssertionCall = {
  assertions: Assertion[];
  frame: Frame;
  timeoutMs: number;
  signal: AbortSignal;
};

export class FakeAssertions implements AssertionEvaluator {
  readonly calls: AssertionCall[] = [];
  private readonly pass: boolean;

  constructor(pass: boolean) {
    this.pass = pass;
  }

  async evaluate(args: AssertionCall): Promise<{ passed: boolean; results: AssertionResult[] }> {
    this.calls.push(args);
    return {
      passed: this.pass,
      results: args.assertions.map((assertion, index): AssertionResult => {
        if (this.pass) {
          return { index, kind: assertion.kind, passed: true, elapsedMs: 1 };
        }
        return {
          index,
          kind: assertion.kind,
          passed: false,
          elapsedMs: 1,
          failure: { reason: 'expected pixel not found' },
        };
      }),
    };
  }
}
