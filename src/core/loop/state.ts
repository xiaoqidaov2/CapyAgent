import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import type { RunState } from '../../contracts/run.js';

/**
 * Run state machine (TRD §4.2, §4.10A). Pure functions only: the caller owns
 * persistence and event emission. Every legal move is registered here; anything
 * else returns `RUN_TRANSITION_INVALID` and leaves the caller's state unchanged.
 */

export const RUN_TRIGGER_VALUES = [
  'start',
  'probe_succeeded',
  'probe_failed',
  'observation_completed',
  'decision_ready',
  'decision_parse_failed',
  'guard_passed',
  'guard_rejected',
  'authorization_required',
  'authorization_granted',
  'authorization_refused',
  'action_dispatched',
  'step_cancelled',
  'dispatch_retry',
  'dispatch_failed',
  'verification_passed',
  'goal_asserted',
  'verification_failed',
  'no_progress',
  'unrecoverable',
  'correction_requested',
  'round_restart',
  'pause',
  'resume',
  'cancel',
  'side_effect_confirmed',
] as const;

export type RunTrigger = (typeof RUN_TRIGGER_VALUES)[number];

export const TERMINAL_STATES = ['Done', 'Failed', 'Aborted', 'BudgetExhausted'] as const;

export function isTerminalState(state: RunState): boolean {
  return (TERMINAL_STATES as readonly RunState[]).includes(state);
}

/**
 * States a paused run may be restored to. `Paused` and
 * `PendingSideEffectConfirmation` are excluded: resuming into them is meaningless
 * and hiding a pending effect would break TRD §4.3.
 */
export function isResumableState(state: RunState): boolean {
  return !isTerminalState(state) && state !== 'Paused' && state !== 'PendingSideEffectConfirmation';
}

/** Context a caller must supply for state-dependent transitions (`resume`, `cancel`). */
export type TransitionContext = {
  /** State the run was in before `pause()`; required for `resume`. */
  resumeState?: RunState;
  /**
   * True when input of an `irreversible` / `dangerous` step was sent (or is
   * possibly sent). Cancelling or resuming with this flag blocks on
   * `PendingSideEffectConfirmation` instead of proceeding.
   */
  hasPendingSideEffect?: boolean;
};

type TransitionTarget =
  | { readonly kind: 'fixed'; readonly state: RunState }
  /** Resume the remembered state, or block on a pending side effect. */
  | { readonly kind: 'resume' }
  /** `PendingSideEffectConfirmation` when a side effect is pending, else `Aborted`. */
  | { readonly kind: 'cancel' }
  /** User instruction if given, else `Paused`. */
  | { readonly kind: 'confirm' };

export type TransitionRule = {
  readonly from: RunState | 'anyNonTerminal';
  readonly trigger: RunTrigger;
  readonly target: TransitionTarget;
  readonly reason: string;
  /** States excluded from a global (`anyNonTerminal`) rule. */
  readonly except?: readonly RunState[];
};

const target = (kind: 'resume' | 'cancel' | 'confirm'): TransitionTarget => ({ kind });
const fixed = (state: RunState): TransitionTarget => ({ kind: 'fixed', state });

/**
 * The transition table, row for row with TRD §4.2. Two deliberate readings:
 *
 * - `Verifying` never returns directly to `Acting`: a failed verification ends the
 *   round and the next attempt re-enters `Observing` (TRD §4.10A). A failure
 *   branch also re-enters `Observing`, which re-checks preconditions.
 * - `CorrectionPending` re-enters `Observing` (`round_restart`); the correction is
 *   injected into `Deciding` once the next observation completes. The §4.2 row
 *   "CorrectionPending → Deciding" would skip the seven-step round.
 */
export const RUN_TRANSITIONS = [
  {
    from: 'Idle',
    trigger: 'start',
    target: fixed('Probing'),
    reason: 'request validated and the window run lock is held',
  },
  {
    from: 'Probing',
    trigger: 'probe_succeeded',
    target: fixed('Observing'),
    reason: 'probe cache hit or probe passed',
  },
  {
    from: 'Probing',
    trigger: 'probe_failed',
    target: fixed('Failed'),
    reason: 'probe failed or the environment is unsupported',
  },
  {
    from: 'Observing',
    trigger: 'observation_completed',
    target: fixed('Deciding'),
    reason: 'capture, assertions and ledger update completed',
  },
  {
    from: 'Deciding',
    trigger: 'decision_ready',
    target: fixed('Guarding'),
    reason: 'decision produced and parsed against the action contract',
  },
  {
    from: 'Deciding',
    trigger: 'decision_parse_failed',
    target: fixed('Failed'),
    reason: 'model output unparseable after the single parse retry',
  },
  {
    from: 'Guarding',
    trigger: 'guard_passed',
    target: fixed('Acting'),
    reason: 'all five guard checks passed',
  },
  {
    from: 'Guarding',
    trigger: 'guard_rejected',
    target: fixed('Verifying'),
    reason: 'guard rejected the step: commit the rejection, then terminate-check',
  },
  {
    from: 'Guarding',
    trigger: 'authorization_required',
    target: fixed('AwaitingAuthorization'),
    reason: 'dangerous action needs per-step authorization; no input sent',
  },
  {
    from: 'AwaitingAuthorization',
    trigger: 'authorization_granted',
    target: fixed('Acting'),
    reason: 'authorization granted and recorded for this step',
  },
  {
    from: 'AwaitingAuthorization',
    trigger: 'authorization_refused',
    target: fixed('Verifying'),
    reason: 'authorization refused or withdrawn: commit the refusal',
  },
  {
    from: 'Acting',
    trigger: 'action_dispatched',
    target: fixed('Verifying'),
    reason: 'input dispatched or read-only action completed',
  },
  {
    from: 'Guarding',
    trigger: 'step_cancelled',
    target: fixed('Verifying'),
    reason: 'cancelStep arrived before input: commit the interrupted step, then decide again',
  },
  {
    from: 'Acting',
    trigger: 'step_cancelled',
    target: fixed('Verifying'),
    reason: 'cancelStep ended the wait before any input: commit the interrupted step',
  },
  {
    from: 'Acting',
    trigger: 'dispatch_retry',
    target: fixed('Acting'),
    reason: 'send failed before input left the process and retry policy allows another attempt',
  },
  {
    from: 'Acting',
    trigger: 'dispatch_failed',
    target: fixed('Failed'),
    reason: 'send failed with no retry path left',
  },
  {
    from: 'Verifying',
    trigger: 'verification_passed',
    target: fixed('Observing'),
    reason: 'post-condition assertions hold and the goal is not reached yet',
  },
  {
    from: 'Verifying',
    trigger: 'goal_asserted',
    target: fixed('Done'),
    reason: 'goal assertions evaluated true by the runtime, not by the model or the device',
  },
  {
    from: 'Verifying',
    trigger: 'verification_failed',
    target: fixed('Observing'),
    reason:
      'assertions failed: retry or failure branch re-enters Observing then Guarding (TRD §4.10A)',
  },
  {
    from: 'Verifying',
    trigger: 'no_progress',
    target: fixed('Failed'),
    reason: 'no-progress threshold reached with no strategy left',
  },
  {
    from: 'Verifying',
    trigger: 'unrecoverable',
    target: fixed('Failed'),
    reason: 'assertion failed and no retry, branch or repair path remains',
  },
  {
    from: 'Verifying',
    trigger: 'correction_requested',
    target: fixed('CorrectionPending'),
    reason: 'user correction queued for the next decision',
  },
  {
    from: 'CorrectionPending',
    trigger: 'round_restart',
    target: fixed('Observing'),
    reason: 'next round starts with a fresh observation; the correction applies at Deciding',
  },
  {
    from: 'Paused',
    trigger: 'resume',
    target: target('resume'),
    reason: 'resume restores the remembered state, or blocks on a pending side effect',
  },
  {
    from: 'Paused',
    trigger: 'cancel',
    target: target('cancel'),
    reason: 'cancelling a paused run',
  },
  {
    from: 'PendingSideEffectConfirmation',
    trigger: 'side_effect_confirmed',
    target: target('confirm'),
    reason: 'pending side effect resolved; return to Paused or the state the user directs',
  },
  {
    from: 'anyNonTerminal',
    trigger: 'pause',
    target: fixed('Paused'),
    reason: 'user pause; the caller records a checkpoint and the current step',
    except: ['Paused', 'PendingSideEffectConfirmation'],
  },
  {
    from: 'anyNonTerminal',
    trigger: 'cancel',
    target: target('cancel'),
    reason: 'stop sending new input; block on confirmation if a side effect may have been sent',
    except: ['PendingSideEffectConfirmation'],
  },
] satisfies readonly TransitionRule[];

type Resolution = { readonly ok: true; readonly state: RunState } | { readonly ok: false };

function matches(rule: TransitionRule, from: RunState, trigger: RunTrigger): boolean {
  if (rule.trigger !== trigger) return false;
  if (rule.from === from) return true;
  if (rule.from !== 'anyNonTerminal') return false;
  if (isTerminalState(from)) return false;
  return !(rule.except ?? []).includes(from);
}

function resolveTarget(rule: TransitionRule, context: TransitionContext | undefined): Resolution {
  switch (rule.target.kind) {
    case 'fixed':
      return { ok: true, state: rule.target.state };
    case 'cancel':
      return {
        ok: true,
        state: context?.hasPendingSideEffect === true ? 'PendingSideEffectConfirmation' : 'Aborted',
      };
    case 'confirm': {
      const resumeState = context?.resumeState;
      if (resumeState === undefined) return { ok: true, state: 'Paused' };
      // Confirming may end a cancelled run as Aborted, but never as a success
      // or other terminal the runtime did not observe.
      const allowed = isResumableState(resumeState) || resumeState === 'Aborted';
      return allowed ? { ok: true, state: resumeState } : { ok: false };
    }
    case 'resume': {
      if (context?.hasPendingSideEffect === true) {
        return { ok: true, state: 'PendingSideEffectConfirmation' };
      }
      const resumeState = context?.resumeState;
      if (resumeState === undefined || !isResumableState(resumeState)) return { ok: false };
      return { ok: true, state: resumeState };
    }
    default:
      // Exhaustive over TransitionTarget; keeps a hostile runtime value from slipping through.
      return { ok: false };
  }
}

function resolveTransition(
  from: RunState,
  trigger: RunTrigger,
  context: TransitionContext | undefined,
): Resolution {
  const rule = RUN_TRANSITIONS.find((candidate) => matches(candidate, from, trigger));
  if (rule === undefined) return { ok: false };
  return resolveTarget(rule, context);
}

/** True when the move is registered; never throws. */
export function canTransition(
  from: RunState,
  trigger: RunTrigger,
  context?: TransitionContext,
): boolean {
  return resolveTransition(from, trigger, context).ok;
}

/**
 * The next state for a legal move. Illegal moves throw
 * `CapyAgentError(RUN_TRANSITION_INVALID)`; the caller keeps `from` unchanged.
 */
export function nextState(
  from: RunState,
  trigger: RunTrigger,
  context?: TransitionContext,
): RunState {
  const resolution = resolveTransition(from, trigger, context);
  if (!resolution.ok) {
    throw new CapyAgentError(
      ERROR.RUN_TRANSITION_INVALID,
      `illegal run transition: ${from} --${trigger}--> rejected`,
    );
  }
  return resolution.state;
}
