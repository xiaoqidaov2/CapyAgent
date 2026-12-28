import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import type { RunState } from '../../src/contracts/run.js';
import {
  canTransition,
  isResumableState,
  isTerminalState,
  nextState,
  RUN_TRANSITIONS,
  RUN_TRIGGER_VALUES,
  type RunTrigger,
  type TransitionContext,
} from '../../src/core/loop/state.js';

// Mirrors RUN_STATE_VALUES in contracts/run.ts; kept local so this suite runs
// without the sibling contracts that run.ts loads at import time.
const ALL_STATES: readonly RunState[] = [
  'Idle',
  'Probing',
  'Observing',
  'Deciding',
  'Guarding',
  'Acting',
  'Verifying',
  'Done',
  'Failed',
  'Aborted',
  'BudgetExhausted',
  'Paused',
  'AwaitingAuthorization',
  'CorrectionPending',
  'PendingSideEffectConfirmation',
];

const TERMINAL: readonly RunState[] = ['Done', 'Failed', 'Aborted', 'BudgetExhausted'];

function assertInvalid(from: RunState, trigger: RunTrigger, context?: TransitionContext): void {
  assert.equal(
    canTransition(from, trigger, context),
    false,
    `${from} --${trigger}--> must be illegal`,
  );
  assert.throws(
    () => nextState(from, trigger, context),
    (error: unknown) =>
      error instanceof CapyAgentError && error.code === ERROR.RUN_TRANSITION_INVALID,
    `${from} --${trigger}--> must throw RUN_TRANSITION_INVALID`,
  );
}

function assertTransition(
  from: RunState,
  trigger: RunTrigger,
  expected: RunState,
  context?: TransitionContext,
): void {
  assert.equal(canTransition(from, trigger, context), true);
  assert.equal(nextState(from, trigger, context), expected);
}

test('happy path walks the seven steps and ends in Done', () => {
  assertTransition('Idle', 'start', 'Probing');
  assertTransition('Probing', 'probe_succeeded', 'Observing');
  assertTransition('Observing', 'observation_completed', 'Deciding');
  assertTransition('Deciding', 'decision_ready', 'Guarding');
  assertTransition('Guarding', 'guard_passed', 'Acting');
  assertTransition('Acting', 'action_dispatched', 'Verifying');
  assertTransition('Verifying', 'verification_passed', 'Observing');
  assertTransition('Verifying', 'goal_asserted', 'Done');
});

test('a guard rejection commits through Verifying without ever acting', () => {
  assertTransition('Guarding', 'guard_rejected', 'Verifying');
  // Verifying entered from the guard has no dispatch, but commit still runs.
  assertTransition('Verifying', 'verification_passed', 'Observing');
});

test('verification never returns directly to Acting (TRD §4.10A)', () => {
  assertInvalid('Verifying', 'action_dispatched');
  assertInvalid('Verifying', 'guard_passed');
  // Retries and failure branches re-enter Observing and then Guarding.
  assertTransition('Verifying', 'verification_failed', 'Observing');
});

test('steps cannot be skipped', () => {
  assertInvalid('Idle', 'observation_completed');
  assertInvalid('Observing', 'guard_passed');
  assertInvalid('Deciding', 'action_dispatched');
  assertInvalid('Guarding', 'action_dispatched');
  assertInvalid('Probing', 'observation_completed');
  // Authorization is only consumable from the waiting state.
  assertInvalid('Acting', 'authorization_granted');
  assertInvalid('Idle', 'guard_passed', { hasPendingSideEffect: true });
});

test('terminal states accept nothing', () => {
  for (const state of TERMINAL) {
    assert.equal(isTerminalState(state), true);
    for (const trigger of RUN_TRIGGER_VALUES) {
      assertInvalid(state, trigger);
    }
  }
});

test('fatal paths end in the matching terminal state', () => {
  assertTransition('Probing', 'probe_failed', 'Failed');
  assertTransition('Deciding', 'decision_parse_failed', 'Failed');
  assertTransition('Acting', 'dispatch_failed', 'Failed');
  assertTransition('Verifying', 'unrecoverable', 'Failed');
  assertTransition('Verifying', 'no_progress', 'Failed');
});

test('dispatch retry stays in Acting', () => {
  assertTransition('Acting', 'dispatch_retry', 'Acting');
});

test('dangerous actions pause for authorization and resume into Acting', () => {
  assertTransition('Guarding', 'authorization_required', 'AwaitingAuthorization');
  assertTransition('AwaitingAuthorization', 'authorization_granted', 'Acting');
  assertTransition('AwaitingAuthorization', 'authorization_refused', 'Verifying');
  // Cancelling while waiting sends nothing.
  assertTransition('AwaitingAuthorization', 'cancel', 'Aborted');
});

test('paused runs restore the remembered state', () => {
  assertTransition('Verifying', 'pause', 'Paused');
  assertTransition('Paused', 'resume', 'Verifying', { resumeState: 'Verifying' });
  assertTransition('AwaitingAuthorization', 'pause', 'Paused');
  assertTransition('Paused', 'resume', 'AwaitingAuthorization', {
    resumeState: 'AwaitingAuthorization',
  });
  assertTransition('CorrectionPending', 'pause', 'Paused');
  assertTransition('Paused', 'resume', 'CorrectionPending', {
    resumeState: 'CorrectionPending',
  });
});

test('resume without a remembered state is illegal', () => {
  assertInvalid('Paused', 'resume');
  assertInvalid('Paused', 'resume', { hasPendingSideEffect: false });
});

test('resume refuses terminal and blocked targets', () => {
  for (const state of TERMINAL) {
    assert.equal(isResumableState(state), false);
    assertInvalid('Paused', 'resume', { resumeState: state });
  }
  assertInvalid('Paused', 'resume', { resumeState: 'Paused' });
  assertInvalid('Paused', 'resume', { resumeState: 'PendingSideEffectConfirmation' });
});

test('pause is illegal while already paused or blocked', () => {
  assertInvalid('Paused', 'pause');
  assertInvalid('PendingSideEffectConfirmation', 'pause');
});

test('cancelling without a sent side effect aborts immediately', () => {
  for (const state of ALL_STATES.filter(
    (candidate) =>
      !isTerminalState(candidate) &&
      candidate !== 'PendingSideEffectConfirmation' &&
      candidate !== 'Paused',
  )) {
    assertTransition(state, 'cancel', 'Aborted');
  }
  assertTransition('Paused', 'cancel', 'Aborted');
});

test('cancelling with a possibly-sent side effect blocks on confirmation', () => {
  assertTransition('Verifying', 'cancel', 'PendingSideEffectConfirmation', {
    hasPendingSideEffect: true,
  });
  assertTransition('Acting', 'cancel', 'PendingSideEffectConfirmation', {
    hasPendingSideEffect: true,
  });
  assertTransition('Paused', 'cancel', 'PendingSideEffectConfirmation', {
    hasPendingSideEffect: true,
  });
});

test('confirmation clears the block only through a legal target', () => {
  assertTransition('PendingSideEffectConfirmation', 'side_effect_confirmed', 'Paused');
  assertTransition('PendingSideEffectConfirmation', 'side_effect_confirmed', 'Verifying', {
    resumeState: 'Verifying',
  });
  assertTransition('PendingSideEffectConfirmation', 'side_effect_confirmed', 'Aborted', {
    resumeState: 'Aborted',
  });
  assertInvalid('PendingSideEffectConfirmation', 'side_effect_confirmed', { resumeState: 'Done' });
  assertInvalid('PendingSideEffectConfirmation', 'side_effect_confirmed', {
    resumeState: 'Paused',
  });
  // A blocked run cannot be cancelled away; it must be confirmed first.
  assertInvalid('PendingSideEffectConfirmation', 'cancel');
  assertInvalid('PendingSideEffectConfirmation', 'resume');
});

test('resume with a pending side effect blocks on confirmation', () => {
  assertTransition('Paused', 'resume', 'PendingSideEffectConfirmation', {
    hasPendingSideEffect: true,
  });
});

test('user corrections wait for the next round and never retract sent input', () => {
  assertTransition('Verifying', 'correction_requested', 'CorrectionPending');
  assertTransition('CorrectionPending', 'round_restart', 'Observing');
  assertInvalid('CorrectionPending', 'decision_ready');
  assertInvalid('CorrectionPending', 'goal_asserted');
  assertInvalid('CorrectionPending', 'authorization_granted');
});

test('unregistered transitions in any live state are rejected without a new state', () => {
  const contexts: ReadonlyArray<TransitionContext | undefined> = [
    undefined,
    { resumeState: 'Verifying' },
    { hasPendingSideEffect: true },
  ];
  for (const state of ALL_STATES.filter((candidate) => !isTerminalState(candidate))) {
    for (const trigger of RUN_TRIGGER_VALUES) {
      for (const context of contexts) {
        const legal = canTransition(state, trigger, context);
        let reached: RunState | undefined;
        try {
          reached = nextState(state, trigger, context);
        } catch (error) {
          assert.ok(error instanceof CapyAgentError);
          assert.equal(error.code, ERROR.RUN_TRANSITION_INVALID);
        }
        assert.equal(legal, reached !== undefined, `${state} --${trigger}--> matrix mismatch`);
        if (reached !== undefined) {
          assert.ok(ALL_STATES.includes(reached));
        }
      }
    }
  }
});

test('every current state is reachable, historical exhaustion is not, and every rule has a reason', () => {
  const seen = new Set<RunState>();
  for (const rule of RUN_TRANSITIONS) {
    assert.ok(rule.reason.length > 0, `${rule.from} --${rule.trigger}--> needs a reason`);
    if (rule.from !== 'anyNonTerminal') seen.add(rule.from);
    switch (rule.target.kind) {
      case 'fixed':
        seen.add(rule.target.state);
        break;
      case 'cancel':
        seen.add('Aborted');
        seen.add('PendingSideEffectConfirmation');
        break;
      case 'resume':
        seen.add('PendingSideEffectConfirmation');
        break;
      case 'confirm':
        seen.add('Paused');
        break;
    }
  }
  for (const state of ALL_STATES) {
    assert.equal(seen.has(state), state !== 'BudgetExhausted', `unexpected reachability: ${state}`);
  }
  for (const state of TERMINAL) {
    assert.equal(
      RUN_TRANSITIONS.some((rule) => rule.from === state),
      false,
      `${state} must not have outgoing transitions`,
    );
  }
});
