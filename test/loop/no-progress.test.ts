import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import type { LedgerDiff, LedgerValue, StateLedger } from '../../src/contracts/run.js';
import { NoProgressDetector, type NoProgressSample } from '../../src/core/loop/no-progress.js';
import { START_MS } from './fixtures.js';

function ledger(fields: Record<string, LedgerValue>): StateLedger {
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

function sample(
  step: number,
  diff: LedgerDiff[],
  options: { digest?: string; counts?: boolean } = {},
): NoProgressSample {
  return {
    stepId: `step-${step}`,
    actionKind: 'tap',
    actionDigest: options.digest ?? `digest-${step}`,
    ledgerDiff: diff,
    counts: options.counts ?? true,
  };
}

const diff = (field: string, before: LedgerValue, after: LedgerValue): LedgerDiff => ({
  field,
  before,
  after,
});

test('five counted steps without progress trip the default window', () => {
  const detector = new NoProgressDetector({ progressFields: ['quest.stage'] });
  const state = ledger({ 'quest.stage': 1, screen: 'menu' });
  for (let step = 1; step <= 4; step += 1) {
    const verdict = detector.observe(sample(step, []), state);
    assert.equal(verdict.detected, false, `step ${step} must still be below the threshold`);
  }
  const verdict = detector.observe(sample(5, []), state);
  assert.equal(verdict.detected, true);
  if (verdict.detected) {
    assert.equal(verdict.reason, 'declared_but_unchanged');
    assert.equal(verdict.windowStepCount, 5);
    assert.deepEqual(verdict.progressFieldsSnapshot, { 'quest.stage': 1 });
  }
});

test('a progress field change resets the window', () => {
  const detector = new NoProgressDetector({ progressFields: ['quest.stage'], windowSteps: 3 });
  const state = ledger({ 'quest.stage': 1 });
  assert.equal(detector.observe(sample(1, []), state).detected, false);
  assert.equal(detector.observe(sample(2, []), state).detected, false);
  const changed = detector.observe(sample(3, [diff('quest.stage', 1, 2)]), state);
  assert.equal(changed.detected, false);
  assert.equal(changed.windowStepCount, 0);
  assert.equal(detector.observe(sample(4, []), state).detected, false);
  assert.equal(detector.observe(sample(5, []), state).detected, false);
  assert.equal(detector.observe(sample(6, []), state).detected, true);
});

test('a change outside progressFields never resets the window', () => {
  const detector = new NoProgressDetector({ progressFields: ['quest.stage'], windowSteps: 3 });
  const state = ledger({ 'quest.stage': 1, screen: 'menu', clock: '12:00' });
  assert.equal(detector.observe(sample(1, []), state).detected, false);
  assert.equal(
    detector.observe(sample(2, [diff('screen', 'menu', 'pause')]), state).detected,
    false,
  );
  const verdict = detector.observe(sample(3, [diff('clock', '12:00', '12:01')]), state);
  assert.equal(verdict.detected, true);
  if (verdict.detected) assert.equal(verdict.reason, 'changed_outside_progress_fields');
});

test('a diff whose value did not actually change is reported as value_unchanged', () => {
  const detector = new NoProgressDetector({ progressFields: ['quest.stage'], windowSteps: 3 });
  const state = ledger({ 'quest.stage': 2 });
  const unchanged = [diff('quest.stage', 2, 2)];
  detector.observe(sample(1, unchanged), state);
  detector.observe(sample(2, unchanged), state);
  const verdict = detector.observe(sample(3, unchanged), state);
  assert.equal(verdict.detected, true);
  if (verdict.detected) assert.equal(verdict.reason, 'value_unchanged');
});

test('a field oscillating between two values is not progress', () => {
  const detector = new NoProgressDetector({ progressFields: ['screen'], windowSteps: 3 });
  const state = ledger({ screen: 'menu' });
  // The first two changes are real moves; after that the field only flips back.
  assert.equal(
    detector.observe(sample(1, [diff('screen', 'menu', 'dialog')]), state).detected,
    false,
  );
  assert.equal(
    detector.observe(sample(2, [diff('screen', 'dialog', 'menu')]), state).detected,
    false,
  );
  assert.equal(
    detector.observe(sample(3, [diff('screen', 'menu', 'dialog')]), state).detected,
    false,
  );
  assert.equal(
    detector.observe(sample(4, [diff('screen', 'dialog', 'menu')]), state).detected,
    false,
  );
  const verdict = detector.observe(sample(5, [diff('screen', 'menu', 'dialog')]), state);
  assert.equal(verdict.detected, true);
  if (verdict.detected) assert.equal(verdict.reason, 'oscillation');
});

test('the same action repeated three times without progress stops earlier than the window', () => {
  const detector = new NoProgressDetector({
    progressFields: ['quest.stage'],
    windowSteps: 20,
    repeatedActionThreshold: 3,
  });
  const state = ledger({ 'quest.stage': 1 });
  const same = { digest: 'same-digest' };
  assert.equal(detector.observe(sample(1, [], same), state).detected, false);
  assert.equal(detector.observe(sample(2, [], same), state).detected, false);
  const verdict = detector.observe(sample(3, [], same), state);
  assert.equal(verdict.detected, true);
  if (verdict.detected) {
    assert.equal(verdict.reason, 'repeated_action');
    assert.equal(verdict.repeatedActionCount, 3);
  }
});

test('a different action breaks the repeated-action streak but not the window', () => {
  const detector = new NoProgressDetector({
    progressFields: ['quest.stage'],
    windowSteps: 3,
    repeatedActionThreshold: 3,
  });
  const state = ledger({ 'quest.stage': 1 });
  assert.equal(detector.observe(sample(1, [], { digest: 'a' }), state).detected, false);
  assert.equal(detector.observe(sample(2, [], { digest: 'a' }), state).detected, false);
  const verdict = detector.observe(sample(3, [], { digest: 'b' }), state);
  assert.equal(verdict.detected, true);
  if (verdict.detected) assert.equal(verdict.reason, 'declared_but_unchanged');
});

test('waits, loading and interrupted rounds are not counted', () => {
  const detector = new NoProgressDetector({ progressFields: ['quest.stage'], windowSteps: 3 });
  const state = ledger({ 'quest.stage': 1 });
  for (let step = 1; step <= 6; step += 1) {
    const verdict = detector.observe(sample(step, [], { counts: false }), state);
    assert.equal(verdict.detected, false, `non-counted step ${step} must not trip the window`);
  }
  assert.equal(detector.observe(sample(7, []), state).detected, false);
  assert.equal(detector.observe(sample(8, []), state).detected, false);
  assert.equal(detector.observe(sample(9, []), state).detected, true);
});

test('reset clears the window and the repeated-action streak', () => {
  const detector = new NoProgressDetector({ progressFields: ['quest.stage'], windowSteps: 3 });
  const state = ledger({ 'quest.stage': 1 });
  detector.observe(sample(1, [], { digest: 'same' }), state);
  detector.observe(sample(2, [], { digest: 'same' }), state);
  detector.reset();
  assert.equal(detector.observe(sample(3, [], { digest: 'same' }), state).detected, false);
  assert.equal(detector.observe(sample(4, [], { digest: 'same' }), state).detected, false);
  assert.equal(detector.observe(sample(5, [], { digest: 'same' }), state).detected, true);
});

test('with no declared progress fields any real change proves progress', () => {
  const detector = new NoProgressDetector({ windowSteps: 3 });
  const state = ledger({ screen: 'menu' });
  assert.equal(detector.observe(sample(1, []), state).detected, false);
  assert.equal(
    detector.observe(sample(2, [diff('screen', 'menu', 'dialog')]), state).detected,
    false,
  );
  assert.equal(detector.observe(sample(3, []), state).detected, false);
  assert.equal(detector.observe(sample(4, []), state).detected, false);
  assert.equal(detector.observe(sample(5, []), state).detected, true);
});

test('the window range and threshold are validated', () => {
  for (const windowSteps of [2, 21, 3.5]) {
    assert.throws(
      () => new NoProgressDetector({ windowSteps }),
      (error: unknown) =>
        error instanceof CapyAgentError && error.code === ERROR.CONTRACT_PARAM_INVALID,
    );
  }
  assert.doesNotThrow(() => new NoProgressDetector({ windowSteps: 3 }));
  assert.doesNotThrow(() => new NoProgressDetector({ windowSteps: 20 }));
  assert.throws(
    () => new NoProgressDetector({ repeatedActionThreshold: 0 }),
    (error: unknown) =>
      error instanceof CapyAgentError && error.code === ERROR.CONTRACT_PARAM_INVALID,
  );
});
